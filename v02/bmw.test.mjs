import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { buildRecallBroker } from './recall.mjs';

const scope = { profile_id:'p', account_id:'a', conversation_id:'c' };
const at = 1_000_000;
const doc = (n, terms, extra = {}) => ({scope, moment_id:`m${n}`, origin_id:`o${n}`, terms,
  vector:{ a:1, b:n % 3 }, cred:1, retention:1, evidence_refs:[`src:${n}`], occurred_utc_ms:at-10_000, ...extra });
const settings = {scope, version:'v', window_edges_s:[0,10,null], scene_mode:'normalized_strength'};
const q = (terms, extra = {}) => ({scope, memory_version:'v', beat_id:'b', turn_id:'t', focus_id:'a', sa_id:'a',
  vector:{ a:1, b:2 }, as_of_utc_ms:at, window_ids:['W1','W2','W3'], terms,
  new_chunks:[{chunk_id:'r',class:'R',amount_u:1},{chunk_id:'v',class:'V',amount_u:.5}], ...extra });
const oracle = (options, query) => buildRecallBroker({...options, lexical_mode:'exhaustive'})(query);
const lexical = batch => batch.hits.filter(h => h.recall_path[0].channel === 'idf').map(h => h.origin_id);

test('BMW skips weak blocks, not ties, and does not prune the scene denominator', () => {
  const moments = Array.from({length:64}, (_,i) => doc(i, i<8 ? ['shared'] : Array(25).fill('shared')));
  const options = {...settings, moments, lexical_block_size:4, parameters:{ K_B:2 }};
  const work = [];
  const broker = buildRecallBroker(options, {onLexicalWork:x=>work.push(x)});
  const query = q(['shared','shared']);
  const got = broker(query);
  assert.deepEqual(got, oracle(options,query));
  assert.deepEqual(lexical(got), ['o0','o1','o2']);
  assert.equal(work[0].blocks_skipped, 14);
  assert.equal(work[0].postings_visited, 8); // the second *equal-bound* block was not skipped
  const scene = got.hits.flatMap(h=>h.contributions);
  assert(scene.length > 0);
  assert(scene.filter(c=>c.class==='R').reduce((s,c)=>s+c.amount_u,0) < got.support);
});

test('WAND hops a global pivot; local bounds skip ranges without merging scores or corpus IDF', () => {
  const moments = Array.from({length:64}, (_,i) => doc(i, i<4 ? ['one','two','rare'] :
    i<32 ? Array(9).fill('one') : i<63 ? ['one'] : ['two','rare','one']));
  const options = {...settings, moments, lexical_block_size:4};
  const work = [];
  const broker = buildRecallBroker(options, {onLexicalWork:x=>work.push(x)});
  const query = q(['rare','one','two'], {query_origin_id:'o0', vector:{}});
  assert.deepEqual(broker(query), oracle(options,query));
  assert.equal(work[0].candidates_scored, 4);
  assert(work[0].blocks_skipped > 0);
  const hop = {...options, lexical_block_size:64};
  assert.deepEqual(buildRecallBroker(hop, {onLexicalWork:x=>work.push(x)})(query), oracle(hop, query));
  assert(work[1].wand_jumps > 0);
});

test('BMW matches an exhaustive list over reordered terms and window, scope, time, and tie cases', () => {
  let seed = 0x8318aa12;
  const rand = n => { seed = (Math.imul(seed,1_664_525)+1_013_904_223)>>>0; return Math.floor(seed/2**32*n); };
  const terms = ['甲','乙','丙','丁','戊','己','庚','辛','壬','癸'];
  const foreign = {...scope, conversation_id:'other'};
  for (let s=0;s<9;s++) {
    const moments = Array.from({length:180}, (_,i) => doc(i,
      Array.from({length:1+rand(8)}, ()=>terms[rand(terms.length)]), {
        scope:i%31===0 ? foreign : scope, cred:(rand(8)+1)/8,
        occurred_utc_ms:at+[1,0,-9999,-10_000,-200_000][rand(5)],
        relation_records:[{scope,record_id:`r${i}`},{scope:foreign,record_id:'not-visible'}],
      }));
    moments.push(structuredClone(moments[17]));
    moments.push(doc(181,['甲'],{innate:true, occurred_utc_ms:null}));
    const options = {...settings, moments, stm_origin_ids:['o7','o8','o181'],
      scene_mode: s%2 ? 'raw_strength' : 'normalized_strength', unavailable_window_ids:s%3===1 ? ['W3'] : [],
      lexical_block_size:[1,4,64][s%3], parameters:{K_I:[1,3,16][s%3],K_B:3}};
    const full = buildRecallBroker({...options, lexical_mode:'exhaustive'});
    const fast = buildRecallBroker(options);
    for(let i=0;i<70;i++) {
      const query = q(Array.from({length:rand(11)},()=>terms[rand(terms.length)]), {
        query_origin_id:`o${rand(180)}`, as_of_utc_ms:at+rand(6)-3,
        sa_id:i%2?'b':'a', focus_id:`f${i}`, vector:{b:rand(17)/8,a:rand(21)/8},
        new_chunks:[{chunk_id:`r${i}`,class:'R',amount_u:1}],
      });
      assert.deepEqual(fast(query),full(query),`snapshot ${s}, request ${i}`);
    }
  }
});

test('batch cache reuses lexical work only, without crossing origin, time, term order or batch', async () => {
  const moments = [doc(0,['甲','乙']),doc(1,['乙']),doc(2,['甲']),doc(3,['甲','乙'],{occurred_utc_ms:at+1})];
  const options = {...settings,moments};
  const search = [];
  const broker = buildRecallBroker(options, {onLexicalWork:x=>search.push(x.cached)});
  const controller = new AbortController();
  const context = () => ({signal:controller.signal, deadline_ms:performance.now()+2000});
  const ctx = context();
  const requests = [q(['甲','乙']),q(['甲','甲','乙'],{focus_id:'second',sa_id:'b',new_chunks:[]}),
    q(['乙','甲']),q(['甲','乙'],{query_origin_id:'o0'}),q(['甲','乙'],{as_of_utc_ms:at+1})];
  const full = buildRecallBroker({...options, lexical_mode:'exhaustive'});
  for (const query of requests) assert.deepEqual(await broker(query,ctx),full(query));
  assert.deepEqual(await broker(requests[0],context()),full(requests[0]));
  assert.deepEqual(search,[false,true,false,false,false,false]);
});

test('dense local recall yields to pending foreground callbacks before finishing', async () => {
  const moments = Array.from({length:20_000}, (_,i)=>doc(i,['common'],{vector:{a:1,b:1,[`k${i}`]:1}}));
  const broker = buildRecallBroker({...settings,moments,parameters:{K_B:1}});
  const controller = new AbortController();
  const pending = setImmediate().then(()=>controller.abort());
  const value = await broker(q(['common']),{signal:controller.signal,deadline_ms:performance.now()+1000});
  assert.equal(controller.signal.aborted,true);
  assert.equal(value,undefined);
  await pending;
});
