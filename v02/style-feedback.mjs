import { digest, id, ms, sameScope } from './contracts.mjs';

const form = x => id(x) && x.isWellFormed() && x.length<=120 && !/[。！？；\r\n]/u.test(x);
export function stageStyleFeedback(trace,event) {
  const rejected={status:'rejected',scope:trace?.scope??null,reason:'style_target_unavailable'};
  const p=event?.payload;
  if(!p||event.kind!=='feedback'||event.trust!=='user'||!id(event.content_ref)||!id(trace?.trace_ref)||
    event.turn_id!==trace.turn_id||!sameScope(event.scope,trace.scope)||p.target_trace_ref!==trace.trace_ref||p.explicit!==true) return rejected;
  if(p.type==='answer_order_first'||p.type==='shorter') {
    const axis=p.type==='shorter'?'detail':'answer_order', used=trace.effective_bands?.[axis];
    if(p.type==='shorter'&&![-1,0,1].includes(used)) return rejected;
    return {status:'local_direction',turn_id:trace.turn_id,scope:{...trace.scope},trace_ref:trace.trace_ref,
      directions:{[axis]:{band:axis==='detail'?Math.max(-1,used-1):1,reason_ref:event.content_ref}}};
  }
  if(p.type!=='word_replace'||!ms(p.slot_index)||!form(p.surface)||!id(trace.lexicon_version)||!id(trace.semantic_signature)) return rejected;
  const slot=trace.slot_realizations?.[p.slot_index];
  if(!slot||!id(slot.entry_id)||p.old_entry_id!==slot.entry_id||!id(slot.criterion_id)||!sameScope(slot.key?.scope,trace.scope)||
    slot.key.band!==trace.effective_bands?.[slot.key.axis_id]) return rejected;
  const delta={op:'replace',scope:trace.scope,base_version:trace.lexicon_version,key:slot.key,old_entry_id:slot.entry_id,
    criterion_id:slot.criterion_id,semantic_signature:trace.semantic_signature,surface:p.surface,feedback_ref:event.content_ref,trace_ref:trace.trace_ref};
  return structuredClone({status:'candidate',delta});
}

/** Publication is a separate, authenticated host operation. Approval must be
 * after independent equivalence/naturalness review, not derived from feedback. */
export function publishLexicon({current,delta,approval}={}) {
  const fail=reason=>({status:'rejected',reason,lexicon:current});
  try {
    if(!id(current?.version)||!Array.isArray(current.entries)||!delta||current.version!==delta.base_version) return fail('lexicon_version_conflict');
    if(approval?.status!=='approved'||approval.base_version!==current.version||!id(approval.next_version)||
      approval.next_version===current.version||approval.delta_digest!==digest(delta)||!sameScope(approval.scope,delta.scope)||
      !sameScope(delta.key?.scope,delta.scope)||approval.criterion_id!==delta.criterion_id||!id(delta.criterion_id)||
      approval.semantic_equivalence!=='verified'||approval.naturalness!=='reviewed'||
      ![approval.approved_by,approval.source_ref,approval.entry_id,delta.feedback_ref,delta.trace_ref,delta.semantic_signature].every(id)) return fail('lexicon_review_required');
    const cell=digest(delta.key);
    const matches=current.entries.map((entry,index)=>({entry,index})).filter(({entry:e})=>e?.status==='approved'&&
      e.entry_id===delta.old_entry_id&&e.criterion_id===delta.criterion_id&&digest(e.key)===cell);
    if(delta.op!=='replace'||!form(delta.surface)||matches.length!==1||current.entries.some(e=>e?.entry_id===approval.entry_id)||
      matches[0].entry.surface===delta.surface) return fail('lexicon_slot_mismatch');
    const {entry,index}=matches[0], next=structuredClone(current);
    next.version=approval.next_version;
    next.entries[index]={key:structuredClone(entry.key),entry_id:approval.entry_id,surface:delta.surface,status:'approved',
      source_ref:approval.source_ref,criterion_id:delta.criterion_id};
    next.entries.push({...structuredClone(entry),status:'inactive'});
    return {status:'published',reason:null,lexicon:next};
  } catch(err) {
    if(err instanceof TypeError || err instanceof RangeError) return fail('lexicon_slot_mismatch');
    throw err;
  }
}
