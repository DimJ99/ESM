import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSentence, checkSent, sentHint, sentEnglish, withFill, buildSentPool, sentTwin, sentSkills, resolveBlame,
  TEMPLATES, enVerb } from '../js/sentEngine.js';
import { skillsOf, skillName } from '../js/srs.js';

const S = (lang, tid, tense, person, fill, extra = {}) => ({ mod: 'sent', lang, tid, tense, person, neg: false, g: 'm', fill, ...extra });
const chicago = { place: { k: 'city', id: 'cikago' }, who: { k: 'name', id: 'dimitrij' }, when: { k: 'when', id: 'sat' } };
const parents = { who: { k: 'ppl', id: 'parent', o: 0 }, topic: { k: 'city', id: 'ohrid' } };
const cookies = { S: { k: 'fam', id: 'grandmother', o: 0 }, rec: { k: 'rec', p: 0, g: 'm' }, obj: { k: 'obj', id: 'cookie', n: 5 } };
const res = (it, a) => checkSent(it, a, { lenient: true });
const ok = (it, a) => assert.equal(res(it, a).result, 'correct', a);
const err = (it, a) => res(it, a).error;

test('the three example sentences', () => {
  const a = S('sr', 'go-city', 'fut', 0, chicago);
  assert.equal(buildSentence(a).en, "I'll go to Chicago with Dimitrij on Saturday.");
  assert.equal(buildSentence(a).canonical, 'Ići ću u Čikago sa Dimitrijem u subotu.');
  assert.equal(sentHint(a).join(' · '), 'ja · ići (future) · u · Čikago · sa · Dimitrij · u · subota');
  assert.equal(buildSentence({ ...a, lang: 'mk' }).canonical, 'Ќе одам во Чикаго со Димитриј во сабота.');

  const b = S('sr', 'talk-about', 'past', 3, parents);
  assert.equal(buildSentence(b).en, 'We talked with my parents about Ohrid.');
  assert.equal(buildSentence(b).canonical, 'Pričali smo sa mojim roditeljima o Ohridu.');
  assert.equal(buildSentence({ ...b, lang: 'mk' }).canonical, 'Зборувавме со моите родители за Охрид.');

  const c = S('sr', 'give-rec', 'past', 2, cookies);
  assert.equal(buildSentence(c).en, 'My grandma gave me five cookies.');
  assert.equal(buildSentence(c).canonical, 'Moja baka mi je dala pet kolača.');
  ok({ ...c, lang: 'mk' }, 'Баба ми ми даде пет колачи');
  ok({ ...c, lang: 'mk' }, 'Мојата баба ми даде пет колача');
});

test('free word order, clitics in second place', () => {
  const a = S('sr', 'go-city', 'fut', 0, chicago);
  ok(a, 'U subotu ću ići u Čikago sa Dimitrijem');
  ok(a, 'Ja ću ići u Čikago s Dimitrijem u subotu');
  ok(a, 'Ići ću sa Dimitrijem u Čikago u subotu');
  assert.equal(err(a, 'Ću ići u Čikago sa Dimitrijem u subotu'), 'clitic');
  const c = S('sr', 'give-rec', 'past', 2, cookies);
  ok(c, 'Dala mi je moja baka pet kolača');
  assert.equal(err(c, 'Moja baka je mi dala pet kolača'), 'order');
  ok({ ...a, lang: 'mk' }, 'Во сабота ќе одам во Чикаго со Димитриј');
});

test('mistakes are decoded per chunk', () => {
  const a = S('sr', 'go-city', 'fut', 0, chicago);
  const r = res(a, 'Ići ću u Čikago sa Dimitrij u subotu');
  assert.equal(r.error, 'case');
  assert.deepEqual(r.blame, ['sfr|sr|sa+ins']);
  assert.equal(err(a, 'Ići ću u Čikagu sa Dimitrijem u subotu'), 'case');
  assert.equal(err(a, 'Ići ću iz Čikaga sa Dimitrijem u subotu'), 'prep');
  assert.equal(err(a, 'Idem u Čikago sa Dimitrijem u subotu'), 'tense');
  assert.equal(err(a, 'Ići ću u Čikago sa Dimitrijem'), 'missing');
  const v = S('sr', 'go-city', 'pres', 4, { place: { k: 'city', id: 'atina' }, who: null, when: null });
  const rv = res(v, 'Ja sam išao u prodavnica');
  assert.equal(rv.chunks[1].given, 'išao');
  assert.equal(rv.chunks[2].error, 'vocab');
  assert.deepEqual(rv.extra, ['ja', 'sam'].filter(x => rv.extra.includes(x)));
  assert.equal(err(a, 'Ići ću u Čikago sa Dimitrijem u subotu sutra'), 'extra');
  assert.equal(err(a, 'Ићи ћу у Чикаго са Димитријем у суботу'), 'script');
  assert.equal(res(a, 'Ici cu u Cikago sa Dimitrijem u subotu').result, 'close');
  assert.equal(err({ ...a, lang: 'mk' }, 'Одам во Чикаго со Димитриј во сабота'), 'ke');

  const c = S('sr', 'give-rec', 'past', 2, cookies);
  assert.equal(err(c, 'Moja baka mi je dala pet kolači'), 'counting');
  assert.equal(err(c, 'Moja baka mi je dao pet kolača'), 'gender');
  assert.equal(err(c, 'Moja baka je dala pet kolača'), 'pronoun');
  assert.equal(err(c, 'Moja baka mi dala pet kolača'), 'auxiliary');
  assert.equal(err({ ...c, lang: 'mk' }, 'Баба ми ми дава пет колачи'), 'aspect');

  const b = S('mk', 'talk-about', 'past', 3, parents);
  assert.equal(err(b, 'Зборувавме со мои родители за Охрид'), 'ownership');
  const bs = S('sr', 'talk-about', 'past', 3, parents);
  assert.equal(err(bs, 'Pričao sam sa mojim roditeljima o Ohridu'), 'person');
  assert.equal(res(bs, 'Pričao sam sa mojim roditeljima o Ohridu').extra.length, 0);
});

test('blame resolves to real skills, and only those fail', () => {
  const c = S('sr', 'give-rec', 'past', 2, cookies);
  const skills = sentSkills(c, skillsOf);
  const r = res(c, 'Moja baka mi je dao pet kolača');
  const keys = resolveBlame(c, r.blame, skillsOf);
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith('agr|sr|f'), keys[0]);
  assert.ok(skills.includes(keys[0]));
  for (const k of skills) assert.ok(!/undefined/.test(skillName(k)), k);
});

test('Macedonian doubling and Serbian dative', () => {
  const w = S('mk', 'wait-for', 'pres', 0, { who: { k: 'name', id: 'marko' }, place: null });
  assert.equal(buildSentence(w).canonical, 'Го чекам Марко.');
  assert.equal(buildSentence({ ...w, lang: 'sr' }).canonical, 'Čekam Marka.');
  const m = S('mk', 'send-message', 'past', 0, { msg: { k: 'obj', id: 'message' }, who: { k: 'fam', id: 'sister', o: 0 }, when: null });
  assert.equal(buildSentence(m).canonical, 'Ѝ пратив порака на сестра ми.');
  assert.equal(buildSentence({ ...m, lang: 'sr' }).canonical, 'Poslao sam poruku mojoj sestri.');
  const k = S('mk', 'almost-forgot', 'past', 0, { obj: { k: 'obj', id: 'key', def: true, pl: true } });
  assert.equal(buildSentence(k).en, 'I almost forgot the keys.');
  assert.equal(buildSentence(k).canonical, 'Речиси ги заборавив клучевите.');
  assert.equal(buildSentence({ ...k, lang: 'sr' }).canonical, 'Skoro sam zaboravio ključeve.');
});

test('two clauses: tired, so I went home / because / although', () => {
  const t = S('sr', 'tired-so', 'past', 0, { pa: { k: 'padj', id: 'tired' }, home: { k: 'venue', id: 'home' } });
  assert.equal(buildSentence(t).en, 'I was tired, so I went home.');
  assert.equal(buildSentence(t).canonical, 'Bio sam umoran, pa sam otišao kući.');
  ok(t, 'Bila sam umorna, pa sam otišla kući');
  ok(t, 'bio sam umoran pa sam otišao kući');
  assert.equal(buildSentence({ ...t, lang: 'mk' }).canonical, 'Бев уморен, па отидов дома.');
  const b = S('sr', 'because-hungry', 'pres', 0, { home: { k: 'venue', id: 'home' }, pa: { k: 'padj', id: 'hungry' } });
  assert.equal(buildSentence(b).canonical, 'Idem kući jer sam gladan.');
  ok(b, 'Idem kući zato što sam gladan');
  const a = S('sr', 'although', 'past', 0, { pa: { k: 'padj', id: 'tired' }, place: { k: 'venue', id: 'gym' } });
  assert.equal(buildSentence(a).canonical, 'Iako sam bio umoran, otišao sam u teretanu.');
  assert.equal(buildSentence({ ...a, lang: 'mk' }).canonical, 'Иако бев уморен, отидов во теретана.');
});

test('English verb forms', () => {
  assert.equal(enVerb('go', 'pres', 2, false, true), 'is going');
  assert.equal(enVerb('go', 'past', 0, true), "didn't go");
  assert.equal(enVerb('have to', 'pres', 2, true), "doesn't have to");
  assert.equal(enVerb('can', 'past', 0, true), "couldn't");
  assert.equal(enVerb('wake up', 'past', 0, false), 'woke up');
  assert.equal(enVerb('be', 'past', 3, true), "weren't");
});

test('every scene builds, in both languages, and accepts its own answer', () => {
  const pool = buildSentPool({ langs: ['sr', 'mk'], tenses: ['pres', 'past', 'fut'], polarity: ['pos', 'neg'] });
  assert.ok(pool.length > 500);
  const tids = new Set(pool.map(p => p.tid));
  for (const t of TEMPLATES) assert.ok(tids.has(t.id), t.id);
  for (const p of pool) {
    for (let k = 0; k < 4; k++) {
      const it = withFill(p);
      const b = buildSentence(it);
      const where = `${it.tid} ${it.lang} ${it.tense} p${it.person}${it.neg ? ' neg' : ''}: ${b.en} → ${b.canonical}`;
      assert.ok(!/undefined|null|\{|\[/.test(b.en + b.canonical), where);
      assert.ok(!/undefined/.test(sentHint(it).join(' ')), where);
      assert.equal(checkSent(it, b.canonical, { lenient: false }).result, 'correct', where);
      const twin = sentTwin(it);
      assert.ok(twin, where);
      const tb = buildSentence(twin);
      assert.equal(checkSent(twin, tb.canonical, { lenient: false }).result, 'correct', `twin ${where} / ${tb.canonical}`);
    }
    assert.ok(sentSkills(p, skillsOf).length > 0, p.tid);
  }
});
