import { cmp, digest, id, refs, sameScope, scopeKey, unique } from './contracts.mjs';
import { safeRelativePath } from './literals.mjs';

export const STYLE_AXES = Object.freeze(['detail','answer_order','register','mitigation','explicitness','rhythm','warmth','playfulness','emotion_colour']);
const bandOK = x => x === -1 || x === 0 || x === 1;
const textOK = x => typeof x==='string' && x.isWellFormed() && id(x);
const labelOK = x => textOK(x) && !/[，。！？；、：「」\n\r]/u.test(x);
const keysAre = (x, names) => x && Object.keys(x).length===names.length && names.every(k=>Object.hasOwn(x,k));
const versions = style => ({profile_version:style.profile?.version ?? null,structure_version:style.structure_version,lexicon_version:style.lexicon?.version ?? null});
const validContext = c => id(c?.channel) && id(c?.relation_scope);
const matchingContext = (a,b) => validContext(a) && validContext(b) && a.channel===b.channel && a.relation_scope===b.relation_scope;
const ordered = (xs,key) => [...xs].sort((a,b)=>cmp(a[key],b[key]));

function validate(plan) {
  if (!scopeKey(plan.scope) || !id(plan.turn_id) || !validContext(plan.context) || plan.act_ref!=='act.inform' || !refs(plan.source_refs) ||
      !plan.node_bindings?.length || !Array.isArray(plan.node_bindings) || !Array.isArray(plan.edges) ||
      !Array.isArray(plan.must_express) || !Array.isArray(plan.optional_allowed) || !Array.isArray(plan.unresolved) || plan.unresolved.length) return false;
  const ids = plan.node_bindings.map(n=>n?.binding_id), edgeIDs = plan.edges.map(e=>e?.edge_binding_id);
  const all = [...ids,...edgeIDs], expressed = [...plan.must_express,...plan.optional_allowed];
  return all.every(id) && unique(all).length===all.length && unique(expressed).length===all.length && expressed.length===all.length &&
    expressed.every(x=>all.includes(x)) && plan.node_bindings.every(n=>id(n.node_id)&&n.slot_values&&refs(n.source_refs)) &&
    plan.edges.every(e=>id(e.edge_type) && ids.includes(e.from_binding_id) && ids.includes(e.to_binding_id) &&
      e.from_binding_id!==e.to_binding_id && refs(e.source_refs) && plan.must_express.includes(e.edge_binding_id) &&
      plan.must_express.includes(e.from_binding_id) && plan.must_express.includes(e.to_binding_id)) &&
    (plan.packaging?.default_optional_ids == null || Array.isArray(plan.packaging.default_optional_ids) &&
      plan.packaging.default_optional_ids.every(x=>plan.optional_allowed.includes(x)));
}

function targets(plan, surface, explicit) {
  const eligible = s => s?.status==='approved' && id(s.version) && sameScope(s.scope,plan.scope) && matchingContext(s,plan.context);
  return Object.fromEntries(STYLE_AXES.map(axis=>{
    for (const [origin,bag] of [['explicit',explicit],['state_rule',eligible(surface.state_rules) ? surface.state_rules.dimension_targets : null],
      ['profile',eligible(surface.profile) ? surface.profile.dimension_targets : null]]) {
      const chosen = bag?.[axis];
      if (bandOK(chosen?.band)) return [axis,{band:chosen.band,origin,...(id(chosen.reason_ref)?{reason_ref:chosen.reason_ref}:{})}];
    }
    return [axis,{band:0,origin:'default'}];
  }));
}

function lexical(plan,surface,axis_id,band,G_level,slot_id,semantic_node_or_edge,construction_id,guard_id,criterion_id,binding_id) {
  const key={scope:plan.scope,channel:plan.context.channel,relation_scope:plan.context.relation_scope,axis_id,band,G_level,slot_id,
    semantic_node_or_edge,construction_id,speech_act:plan.act_ref,guard_id};
  const wanted=digest(key);
  const rows=surface.lexicon?.entries;
  if (!Array.isArray(rows)||!id(surface.lexicon.version)) return null;
  const entry=rows.find(e=>e?.status==='approved' && id(e.entry_id) && id(e.source_ref) && textOK(e.surface) && e.criterion_id===criterion_id &&
    e.key!=null && digest(e.key)===wanted);
  return entry ? {surface:entry.surface,slot:{key,entry_id:entry.entry_id,criterion_id,binding_id,source_ref:entry.source_ref}} : null;
}

const shownNumber = n => ['零','一','二','三','四','五','六','七','八','九','十'][n] ?? String(n);
function receipt(s) {
  if (!safeRelativePath(s.path) || !Number.isSafeInteger(s.line) || s.line<1) return null;
  if (s.status==='awaiting_confirmation' && keysAre(s,['status','path','line'])) return `读取 ${s.path} 第${s.line}行，等你确认`;
  if (s.status==='verified' && keysAre(s,['status','path','line','result','evidence_ref']) && typeof s.result==='string' && s.result.isWellFormed() &&
      s.result.length<=2048 && labelOK(s.evidence_ref)) return `${s.path} 第${s.line}行是「${s.result.replace(/[\\「」\u0000-\u001f\u007f]/gu,x=>`\\u{${x.codePointAt(0).toString(16)}}`)}」（依据：${s.evidence_ref}）`;
  return null;
}
function literalNode(n) {
  const s=n.slot_values;
  switch(n.node_id) {
    case 'ev.traffic_jam': return keysAre(s,['place','aspect']) && labelOK(s.place) && s.aspect==='occurred' ? `${s.place}堵车了` : null;
    case 'ev.arrive_late': return keysAre(s,['actor','late_by_minutes','modality']) && labelOK(s.actor) && s.modality==='forecast' &&
      Number.isSafeInteger(s.late_by_minutes)&&s.late_by_minutes>0 ? `${s.actor}会晚${shownNumber(s.late_by_minutes)}分钟` : null;
    case 'receipt.read_line': return receipt(s);
    case 'rel.containment_proof': return keysAre(s,['path','edge_refs']) && s.path?.length===3 && s.path.every(x=>id(x?.entity_id)&&labelOK(x.label)) &&
      unique(s.path.map(x=>x.entity_id)).length===3 && refs(s.edge_refs) && s.edge_refs.length===2 ? `${s.path[0].label}在${s.path[2].label}的${s.path[1].label}里` : null;
    default: return null;
  }
}

/** Deterministic expression of a previously approved plan. New constructions
 * require a new renderer or registered structural rule, not arbitrary words. */
export function encodeAnswer({plan,approval,surface,directions={}}={}) {
  const fail = reason => ({status:'unrealizable',reason,payload:null,trace:null});
  try {
    if (approval?.status!=='approved' || approval.turn_id!==plan?.turn_id || !sameScope(approval.scope,plan?.scope) ||
        approval.plan_digest!==digest(plan)) return fail('answer_plan_not_approved');
    if (!validate(plan) || !id(surface?.structure_version)) return fail('answer_unrealizable');
    const requested_bands=targets(plan,surface,directions);
    const effective_bands=Object.fromEntries(STYLE_AXES.map(k=>[k,0])), fallback_reason={};
    const use=(axis,actual,reason='construction_not_applicable')=>{
      effective_bands[axis]=actual;
      if (actual!==requested_bands[axis].band) fallback_reason[axis]=reason;
    };
    const chosen=new Set(plan.must_express), details=requested_bands.detail.band;
    const selected=details<0 ? [] : details>0 ? plan.optional_allowed : plan.packaging?.default_optional_ids ?? [];
    const baseline=new Set(plan.packaging?.default_optional_ids ?? []);
    for(const x of selected) chosen.add(x);
    use('detail',selected.length!==baseline.size || selected.some(x=>!baseline.has(x)) ? details : 0, 'detail_has_no_applicable_change');
    const nodes=plan.node_bindings.filter(n=>chosen.has(n.binding_id));
    const structure_path=[], rule_ids=[], slot_realizations=[], atoms=[];
    let text='';
    const put=(...parts)=>{
      for(const part of parts) {
        if(typeof part==='string') text+=part;
        else { const start_byte=Buffer.byteLength(text); text+=part.surface;
          slot_realizations.push({...part.slot,start_byte,end_byte:Buffer.byteLength(text)}); }
      }
    };
    let order=nodes.map(n=>n.binding_id);
    if(!nodes.length) return fail('answer_unrealizable');
    if (plan.edges.length) {
      const e=plan.edges[0];
      const c=nodes.find(n=>n.binding_id===e.from_binding_id), r=nodes.find(n=>n.binding_id===e.to_binding_id);
      if(plan.edges.length!==1 || nodes.length!==2 || e.edge_type!=='rel.cause' || c?.node_id!=='ev.traffic_jam' ||
        r?.node_id!=='ev.arrive_late' || !literalNode(c) || !literalNode(r)) return fail('answer_unrealizable');
      const get=(band)=>{
        const layout=band>0 || band===0&&nodes[0]===r ? 'result_first':'cause_first';
        const link=(slot)=>lexical(plan,surface,'answer_order',band,'G2',slot,e.edge_type,layout,'grounded_cause','rel.cause',e.edge_binding_id);
        const cause=link('cause_marker'), result=layout==='cause_first' ? link('result_marker'):null;
        return cause&&(layout==='result_first'||result)?{layout,cause,result}:null;
      };
      const target=requested_bands.answer_order.band, selected=get(target), got=selected??get(0);
      if (!got) return fail('answer_unrealizable');
      use('answer_order',selected?target:0,'lexicon_band_unavailable');
      if(got.layout==='result_first'){order=[r.binding_id,c.binding_id];put(literalNode(r),'，',got.cause,literalNode(c),'。');}
      else {order=[c.binding_id,r.binding_id];put(got.cause,literalNode(c),'，',got.result,literalNode(r),'。');}
      structure_path.push({level:'G2',construction_id:got.layout,edge_binding_id:e.edge_binding_id,direction:[c.binding_id,r.binding_id]});
      rule_ids.push(`zh:${got.layout}`); atoms.push(e.edge_binding_id,...order);
    } else {
      use('answer_order',0,'no_approved_order_edge');
      for (const n of nodes) {
        if(n.node_id==='ev.check') {
          const s=n.slot_values;
          if(!keysAre(s,['actor','theme','theme_ref','theme_kind','aspect']) || !labelOK(s.actor) || !labelOK(s.theme) ||
             !id(s.theme_ref) || !id(s.theme_kind) || s.aspect!=='completed') return fail('answer_unrealizable');
          const wanted=requested_bands.register.band;
          const permitted=wanted!==-1 || plan.packaging?.topic_unique===true && plan.packaging.topic_ref===s.theme_ref;
          const construction=b=>b<0?'topic_comment':b>0?'jiang_disposal':'svo';
          const word=b=>lexical(plan,surface,'register',b,'G5','check_completed',n.node_id,construction(b),s.theme_kind,'check.completed',n.binding_id);
          const selected=permitted?word(wanted):null, got=selected??word(0);
          if(!got) return fail('answer_unrealizable');
          const band=selected?wanted:0;
          if (nodes.length>1 && nodes.some(o=>o!==n&&o.node_id==='ev.check')) return fail('answer_unrealizable');
          use('register',band,permitted?'lexicon_band_unavailable':'topic_not_unique');
          structure_path.push({level:'G3',construction_id:construction(band),binding_id:n.binding_id,
            render_order:band<0?['theme','actor','predicate']:band>0?['actor','theme','predicate']:['actor','predicate','theme']});
          rule_ids.push(`zh:${construction(band)}`);
          if(band<0) put(s.theme,'，',s.actor,got,'。');
          else if(band>0) put(s.actor,'已将',s.theme,got,'。');
          else put(s.actor,got,s.theme,'。');
        } else {
          const value=literalNode(n);
          if(value===null) return fail('answer_unrealizable');
          structure_path.push({level:'G3',construction_id:n.node_id,binding_id:n.binding_id});
          rule_ids.push(`zh:${n.node_id}`); put(value,'。');
        }
        atoms.push(n.binding_id);
      }
    }
    if(plan.must_express.some(x=>!atoms.includes(x))) return fail('answer_unrealizable');
    for(const axis of STYLE_AXES) if (requested_bands[axis].band!==effective_bands[axis]&&!fallback_reason[axis]) use(axis,0);
    structure_path.unshift({level:'G1',construction_id:'presentation_order',order});
    const semantic_signature=digest({scope:plan.scope,act_ref:plan.act_ref,node_bindings:ordered(plan.node_bindings,'binding_id'),
      edges:ordered(plan.edges,'edge_binding_id'),must_express:[...plan.must_express].sort(cmp),optional_allowed:[...plan.optional_allowed].sort(cmp),source_refs:[...plan.source_refs].sort(cmp)});
    const trace={turn_id:plan.turn_id,scope:plan.scope,semantic_signature, structure_path,rule_ids:unique(rule_ids),
      requested_bands,effective_bands,slot_realizations,fallback_reason,expressed_ids:atoms,...versions(surface)};
    const trace_ref=digest(trace);
    return structuredClone({status:'encoded',reason:null,payload:{turn_id:plan.turn_id,text,trace_ref},trace:{...trace,trace_ref}});
  } catch (err) {
    if(err instanceof TypeError || err instanceof RangeError) return fail('answer_unrealizable');
    throw err;
  }
}
