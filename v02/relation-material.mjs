import { cmp, digest, id, refs, sameScope, unique } from './contracts.mjs';
import { inferRelation } from './relation.mjs';

const unavailable = reason => ({status:'unresolved',reason,claim:null,entity_path:[],steps:[],premise_record_ids:[],evidence_refs:[],conflicts:[]});
const order = xs => unique(xs).sort(cmp);
const recordShape = (r,refs) => ({
  record_id:r.record_id, scope:r.scope, status:r.status,
  valid_from_utc_ms:r.valid_from_utc_ms ?? null, valid_to_utc_ms:r.valid_to_utc_ms ?? null,
  conclusion:{from_id:r.conclusion.from_id,to_id:r.conclusion.to_id,relation_id:r.conclusion.relation_id,
    direction:r.conclusion.direction,polarity:r.conclusion.polarity,evidence_refs:order(refs)},
});

/** Bind a graph query to named, completed recall batches. A keyword-only hit
 * is not a premise. Copies of one record add provenance, not votes. */
export function relationFromRecall(p, recall, config) {
  const relation=p.decision?.relation;
  if (relation == null) return null;
  const {query,focus_ids,teacher_evidence_refs}=relation;
  const failed=reason=>({source:'recall',proof:unavailable(reason),sources:[],records:[],query});
  if (!Array.isArray(focus_ids)||!focus_ids.length||!focus_ids.every(id)||unique(focus_ids).length!==focus_ids.length) return failed('invalid_relation_foci');
  const batches=focus_ids.map(focus_id=>recall.batches.find(b=>b.focus_id===focus_id));
  if (batches.some(b=>!b||!['ready','no_evidence'].includes(b.status))) return failed('memory_unavailable');
  const records=new Map();
  for(const b of batches) for(const hit of b.hits) {
    if (!hit.recall_path.some(x=>x.channel==='scene')||!Array.isArray(hit.relation_records)) continue;
    for(const r of hit.relation_records) {
      const edge=r?.conclusion;
      if (!id(r?.record_id)||!sameScope(r.scope,p.state.scope)||r.status!=='verified'||
          edge?.relation_id!==query?.relation_id||edge?.direction!==query?.direction||![edge?.from_id,edge?.to_id].every(id)||
          !['positive','negative'].includes(edge.polarity)||!refs(edge.evidence_refs)||
          !edge.evidence_refs.every(x=>hit.evidence_refs.includes(x))) continue;
      // A missing upper bound isn't an explicitly open-ended record.
      if (!Object.hasOwn(r,'valid_to_utc_ms')) continue;
      const row=recordShape(r,edge.evidence_refs);
      const prior=records.get(row.record_id);
      if (prior&&digest(prior.row)!==digest(row)) return failed('ambiguous_relation_record');
      const origins=prior?.origins??[];
      origins.push({focus_id:b.focus_id,origin_id:hit.origin_id,moment_id:hit.moment_id,request_key:b.request_key});
      records.set(row.record_id,{row,origins});
    }
  }
  const rows=[...records.values()].sort((a,b)=>cmp(a.row.record_id,b.row.record_id));
  const proof=inferRelation({scope:p.state.scope,as_of_utc_ms:p.as_of_utc_ms,query,records:rows.map(x=>x.row),
    relation_rules:config.relation_rules});
  const sources=rows.map(({row,origins})=>({record_id:row.record_id,focus_ids:order(origins.map(x=>x.focus_id)),origins}));
  return {source:'recall',proof,sources,records:rows.map(x=>x.row),query,teacher_evidence_refs};
}

export function relationTrace(material) {
  if (!material) return null;
  const {source,proof,request_id} = material;
  const used=new Set([...proof.premise_record_ids,...proof.conflicts.flatMap(c=>c.premise_record_ids)]);
  return {source,proof,sources:material.sources.filter(s=>used.has(s.record_id)),...(request_id?{request_id}:{})};
}

export function approvedProofMatches(plan, material) {
  const nodes=Array.isArray(plan?.node_bindings)?plan.node_bindings.filter(n=>n?.node_id==='rel.containment_proof'):[];
  if (!material) return nodes.length===0;
  const proof=material.proof, node=nodes[0], path=node?.slot_values?.path, edges=node?.slot_values?.edge_refs;
  return proof.status==='derived'&&nodes.length===1&&Array.isArray(plan.must_express)&&plan.must_express.includes(node.binding_id)&&
    Array.isArray(path)&&digest(path.map(x=>x?.entity_id??null))===digest(proof.entity_path)&&
    Array.isArray(edges)&&digest(edges)===digest(proof.premise_record_ids)&&refs(node.source_refs)&&refs(plan.source_refs)&&
    proof.evidence_refs.flat().every(x=>node.source_refs.includes(x)&&plan.source_refs.includes(x));
}
