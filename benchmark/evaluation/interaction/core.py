"""Interaction response contract and deterministic scoring; no judge calls here."""
import copy
import math

MAX_TRUNCATION_SECONDS = 1.0
GROUPS = ('interaction_rejection', 'interaction')


def _nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def _finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_benchmark(rows):
    """Validate the frozen expected-behavior annotations before scoring."""
    ids = set()
    for row in rows:
        key = row.get('annotation_id')
        if not _nonempty(key) or key in ids:
            raise ValueError('Empty or duplicate interaction annotation_id')
        ids.add(key)
        if row.get('group') not in GROUPS:
            raise ValueError(f'{key}: expected interaction benchmark format and group')
        if not all(_nonempty(row.get(field)) for field in ('source_video', 'edit_prompt')):
            raise ValueError(f'{key}: source video and edit prompt required')
        images = row.get('reference_images')
        if not isinstance(images, list) or not images or not all(map(_nonempty, images)):
            raise ValueError(f'{key}: reference images required')
        duration = row.get('ref_duration_seconds')
        if not _finite_number(duration) or duration <= 0:
            raise ValueError(f'{key}: invalid REF duration')
        events = row.get('events')
        if not isinstance(events, list) or not events:
            raise ValueError(f'{key}: at least one expected behavior required')
        event_ids = set()
        for event in events:
            if not all(_nonempty(event.get(field)) for field in
                       ('event_id', 'action_tag', 'expected_behavior')):
                raise ValueError(f'{key}: event ID, action tag and expected behavior required')
            event_id = event['event_id']
            if event_id in event_ids:
                raise ValueError(f'{key}: duplicate event ID {event_id}')
            event_ids.add(event_id)
            interval = event['ref_interval']
            if interval is not None:
                start, end = interval['start_seconds'], interval['end_seconds']
                if not (_finite_number(start) and _finite_number(end) and
                        0 <= start < end <= duration + 0.001):
                    raise ValueError(f'{key}/{event_id}: invalid REF interval')
                if not _nonempty(event.get('source_action')):
                    raise ValueError(f'{key}/{event_id}: REF action required with an interval')
            elif 'source_action' in event:
                raise ValueError(f'{key}/{event_id}: output-only criterion cannot include REF action')
    if not ids:
        raise ValueError('No interaction tasks')
    return rows

PROTOCOL_ID = 'tryon-interaction'
EVENT_DIMENSIONS = {'action_appropriateness': '动作符合度', 'garment_response': '服饰响应符合度'}
TRYON_DIMENSIONS = {'clothing_consistency': '服饰还原', 'non_edit_region_consistency': '非编辑保持', 'visual_quality': '视觉质量'}
DIMENSIONS = {**EVENT_DIMENSIONS, **TRYON_DIMENSIONS, 'tryon_quality': '试衣效果'}
WEIGHTS = {'tryon_quality': .4, 'action_appropriateness': .3, 'garment_response': .3}
TRYON_WEIGHTS = {'clothing_consistency': .5, 'non_edit_region_consistency': .3, 'visual_quality': .2}
CHECKS = {
 'clothing_consistency': ['category_layering','sleeve_cuff','neckline_shoulder','length_hem','pattern_text_logo','structure_accessories','material_fit','color'],
 'non_edit_region_consistency': ['other_clothes_accessories','necessary_outfit_completion','scene_camera_objects','person_preservation'],
 'visual_quality': ['clarity_detail','noise_compression_exposure','artifacts_fusion','anatomy_structure_lighting','background_quality'],
}
ALLOWED = {
 'clothing_consistency': [(0,1,2,3)]*7+[(0,.5,1,2)],
 'non_edit_region_consistency': [(0,1,3,5),(0,1),(0,1,2,3),(0,3,5)],
 'visual_quality': [(0,1,2,3)]*5,
}


def obj(properties):
    return {'type':'OBJECT','properties':properties,'required':list(properties)}


def arr(items, **kw):
    return {'type':'ARRAY','items':items,**kw}


def string(*values, nullable=False):
    return {'type':'STRING', **({'enum':list(values)} if values else {}), **({'nullable':True} if nullable else {})}


def schema(events, group):
    if group not in GROUPS:
        raise ValueError('Unknown interaction group')
    number = {'type':'NUMBER','nullable':True}
    integer = {'type':'INTEGER'}
    evidence = arr(obj({'media':string('RESULT','SOURCE','REF_IMAGE'), 'seconds':number,
                        'reference_index':{'type':'INTEGER','nullable':True},'observation':string()}))
    judgment = {'score':number,'reason':string(),'issue':string(nullable=True),'evidence':evidence}
    quality = {}
    for dim in TRYON_DIMENSIONS:
        check = obj({'check_id':string(*CHECKS[dim]),'status':string('observed','not_applicable','not_observable'),
                     'deduction':{'type':'NUMBER'},'reason':string(),'evidence':evidence})
        fields = {**judgment, 'checks':arr(check)}
        if dim == 'clothing_consistency':
            fields.update({k:integer for k in ('success_count','failure_count','unobservable_count')})
        if dim == 'visual_quality':
            fields['cap'] = {'type':'INTEGER','nullable':True}
        quality[dim] = obj(fields)
    event = obj({'event_id':string(*[e['event_id'] for e in events]),'semantic_goal':string(),
                 'process_constraints':arr(string()),'forbidden_responses':arr(string()),
                 'execution_mode':string('exact_process','reasonable_alternative','already_satisfied','partial','missing','unobservable'),
                 'process_match':string('matched','partly_matched','not_matched','unobservable'),
                 'process_match_reason':string(),
                 **{d:obj({**judgment,'score':{'type':'INTEGER','nullable':True}}) for d in EVENT_DIMENSIONS}})
    return obj({'protocol':string(PROTOCOL_ID), 'tryon_quality':obj({
        'targets':arr(obj({'target_id':string(),'description':string(),'reference_indices':arr(integer),
                           'status':string('success','failure','unobservable'),'reason':string(),'evidence':evidence}),minItems=1),
        **quality,
        'preservation_exemptions':arr(obj({'event_id':string(*[e['event_id'] for e in events]),'change':string(),'justification':string(),'evidence':evidence})),
    }), 'events':arr(event,minItems=len(events),maxItems=len(events))})


def fail(message):
    raise ValueError(message)


def finite(v):
    return type(v) in (int,float) and math.isfinite(v)


def validate_shape(value, spec, path='answer'):
    if value is None:
        if spec.get('nullable'): return
        fail(path+': null is not allowed')
    typ=spec['type']
    if typ=='OBJECT':
        if not isinstance(value,dict) or set(value)!=set(spec['properties']): fail(path+': fields differ')
        for k,s in spec['properties'].items(): validate_shape(value[k],s,path+'.'+k)
    elif typ=='ARRAY':
        if not isinstance(value,list): fail(path+': array required')
        if not spec.get('minItems',0)<=len(value)<=spec.get('maxItems',math.inf): fail(path+': wrong array length')
        for i,v in enumerate(value): validate_shape(v,spec['items'],f'{path}[{i}]')
    elif typ=='STRING':
        if not isinstance(value,str) or not value.strip(): fail(path+': nonempty string required')
    elif typ=='INTEGER':
        if type(value) is not int: fail(path+': integer required')
    elif typ=='NUMBER':
        if not finite(value): fail(path+': finite number required')
    else: fail('Unsupported schema type '+typ)
    if 'enum' in spec and value not in spec['enum']: fail(path+': invalid enum')


def _evidence_check(items, row, result_duration, source_duration, result_times=0, require_source=False, refs=None):
    times=set(); seen_source=False; seen_refs=set()
    for e in items:
        media=e['media']; t=e['seconds']; idx=e['reference_index']
        if media=='REF_IMAGE':
            if t is not None or type(idx) is not int or not 0<=idx<len(row['reference_images']): fail('Invalid reference evidence')
            seen_refs.add(idx)
        else:
            duration=result_duration if media=='RESULT' else source_duration
            if idx is not None or not finite(t) or not 0<=t<duration: fail('Evidence time outside media (end excluded)')
            if media=='RESULT': times.add(t)
            else: seen_source=True
    if len(times)<result_times: fail('Insufficient distinct RESULT timestamps')
    if require_source and not seen_source: fail('Preservation needs SOURCE evidence')
    if refs is not None and not seen_refs.intersection(refs): fail('Target needs matched reference evidence')


def evidence_check(items, row, result_duration, source_duration, result_times=0,
                   require_source=False, refs=None, path="evidence"):
    try:
        _evidence_check(items, row, result_duration, source_duration,
                        result_times, require_source, refs)
    except ValueError as exc:
        observed = ", ".join(
            f"{e['media']}@{e['seconds']}" if e['media'] != 'REF_IMAGE'
            else f"REF_IMAGE[{e['reference_index']}]" for e in items
        ) or "empty"
        raise ValueError(f"{path}: {exc}; observed=[{observed}]") from exc


def check_judgment(j, maximum, path="judgment"):
    value=j['score']
    if value is not None and not 0<=value<=maximum: fail(path+': Score outside allowed range')
    if value==maximum:
        if j['issue'] is not None: fail(path+'.issue: Full score requires null issue')
    elif not j['issue']: fail(path+'.issue: Lower/unobservable score needs a nonempty issue')


def validate(answer, row, result_duration, source_duration=None):
    source_duration=source_duration if source_duration is not None else row['ref_duration_seconds']
    if not all(finite(t) and t>0 for t in (result_duration,source_duration)): fail('Positive media durations required')
    validate_shape(answer,schema(row['events'],row['group']))
    q=answer['tryon_quality']; targets=q['targets']; ids=set(); counts={'success':0,'failure':0,'unobservable':0}
    for ti,t in enumerate(targets):
        if t['target_id'] in ids: fail('Duplicate target_id')
        ids.add(t['target_id']); counts[t['status']]+=1
        refs=t['reference_indices']
        if len(refs)!=len(set(refs)) or any(not 0<=i<len(row['reference_images']) for i in refs): fail('Invalid target reference mapping')
        known=t['status']!='unobservable'
        if known and not refs: fail('Scored target needs matched reference')
        evidence_check(t['evidence'],row,result_duration,source_duration,result_times=int(known),refs=refs if known else None,path=f'tryon_quality.targets[{ti}].evidence')
    for dim in TRYON_DIMENSIONS:
        j=q[dim]; check_judgment(j,10,path='tryon_quality.'+dim)
        evidence_check(j['evidence'],row,result_duration,source_duration,
                       result_times=2 if j['score'] is not None else 0,
                       require_source=dim=='non_edit_region_consistency' and j['score'] is not None,
                       path='tryon_quality.'+dim+'.evidence')
        checks=j['checks']
        failure_branch=dim=='clothing_consistency' and counts['failure']>0
        if failure_branch:
            if checks: fail('Failure-ratio branch must not add detail deductions')
        else:
            if [c['check_id'] for c in checks]!=CHECKS[dim]: fail('Checks missing, duplicated or out of order')
            for ci,(c,allowed) in enumerate(zip(checks,ALLOWED[dim])):
                if c['deduction'] not in allowed: fail('Invalid deduction tier')
                if c['status']!='observed' and c['deduction']!=0: fail('Unobserved check cannot deduct')
                evidence_check(c['evidence'],row,result_duration,source_duration,
                               result_times=1 if c['status']=='observed' else 0,
                               require_source=dim=='non_edit_region_consistency' and c['deduction']>0,
                               path=f'tryon_quality.{dim}.checks[{ci}].evidence')
        expected=max(0,10-sum(c['deduction'] for c in checks))
        if dim=='clothing_consistency':
            for field,status in [('success_count','success'),('failure_count','failure'),('unobservable_count','unobservable')]:
                if j[field]!=counts[status]: fail('Target counts disagree')
            observed=counts['success']+counts['failure']
            if not observed: expected=None
            elif failure_branch: expected=10*counts['success']/observed
            elif not any(c['status']=='observed' for c in checks): fail('Successful target requires observable clothing checks')
        elif dim=='visual_quality':
            cap=j['cap']
            if cap not in (None,0,2): fail('Invalid visual cap')
            if cap is not None:
                if j['score'] is None or not j['issue']: fail('Visual cap requires observed evidence and issue')
                expected=min(expected,cap)
            elif not any(c['status']=='observed' for c in checks): expected=None
        elif not any(c['status']=='observed' for c in checks): expected=None
        if (expected is None)!=(j['score'] is None) or (expected is not None and not math.isclose(j['score'],expected,abs_tol=1e-6,rel_tol=0)):
            fail(dim+': score disagrees with deterministic formula/observability')
    expected_ids=[e['event_id'] for e in row['events']]
    if [e['event_id'] for e in answer['events']]!=expected_ids: fail('Event IDs/order differ')
    for ei,e in enumerate(answer['events']):
        for dim in EVENT_DIMENSIONS:
            j=e[dim]; check_judgment(j,5,path=f'events[{ei}].{dim}')
            evidence_check(j['evidence'],row,result_duration,source_duration,result_times=2 if j['score'] is not None else 0,path=f'events[{ei}].{dim}.evidence')
        if e['execution_mode']=='already_satisfied':
            if any(e[d]['score'] is not None and e[d]['score']>4 for d in EVENT_DIMENSIONS): fail('Already-satisfied dynamic alternative is capped at 4')
        if e['execution_mode']=='exact_process' and e['process_match']!='matched': fail('Exact process needs matched diagnostic')
    for pi,e in enumerate(q['preservation_exemptions']):
        if e['event_id'] not in expected_ids: fail('Unknown exemption event')
        evidence_check(e['evidence'],row,result_duration,source_duration,result_times=1,require_source=True,path=f'tryon_quality.preservation_exemptions[{pi}].evidence')
    return copy.deepcopy(answer)


def complete_mean(values):
    return sum(values)/len(values) if values and all(v is not None for v in values) else None


def score(answer):
    # Recompute try-on scores from checks/target judgments, never from a model total.
    q=answer['tryon_quality']; c=q['clothing_consistency']; targets=q['targets']
    s=sum(t['status']=='success' for t in targets); f=sum(t['status']=='failure' for t in targets)
    dims={}
    for dim in TRYON_DIMENSIONS:
        j=q[dim]
        value=None if j['score'] is None else max(0,10-sum(x['deduction'] for x in j['checks']))
        if dim=='clothing_consistency': value=None if s+f==0 else (10*s/(s+f) if f else value)
        if dim=='visual_quality' and j['cap'] is not None and value is not None: value=min(value,j['cap'])
        dims[dim]=value
    t10=sum(dims[d]*w for d,w in TRYON_WEIGHTS.items()) if all(dims[d] is not None for d in TRYON_WEIGHTS) else None
    dims['tryon_quality']=None if t10 is None else t10/2
    for d in EVENT_DIMENSIONS: dims[d]=complete_mean([e[d]['score'] for e in answer['events']])
    total=sum(dims[d]*w for d,w in WEIGHTS.items()) if all(dims[d] is not None for d in WEIGHTS) else None
    return {'protocol':PROTOCOL_ID,'overall_score':total,'dimensions':dims,'weights':WEIGHTS,
            'tryon_weights':TRYON_WEIGHTS,'dimension_maxima':{d:10 if d in TRYON_DIMENSIONS else 5 for d in DIMENSIONS},
            'expected_events':len(answer['events']),
            'scored_events':sum(all(e[d]['score'] is not None for d in EVENT_DIMENSIONS) for e in answer['events']),
            'target_coverage':{'success':s,'failure':f,'unobservable':len(targets)-s-f},
            'check_coverage':{d:{status:sum(c['status']==status for c in q[d]['checks']) for status in ('observed','not_applicable','not_observable')} for d in TRYON_DIMENSIONS},
            'process_match':{e['event_id']:e['process_match'] for e in answer['events']}}


def truncation_penalty(source_duration,result_duration,event_count):
    if not all(_finite_number(v) and v > 0 for v in (source_duration, result_duration)):
        raise ValueError('Positive source and result durations required')
    shortfall = source_duration - result_duration
    if shortfall < MAX_TRUNCATION_SECONDS and not math.isclose(
            shortfall, MAX_TRUNCATION_SECONDS, rel_tol=0, abs_tol=1e-9):
        return None
    return {'protocol':PROTOCOL_ID,'overall_score':0,'dimensions':{d:0 for d in DIMENSIONS},
            'scored_events':event_count,'expected_events':event_count,
            'weights':WEIGHTS,'tryon_weights':TRYON_WEIGHTS,
            'dimension_maxima':{d:10 if d in TRYON_DIMENSIONS else 5 for d in DIMENSIONS},
            'rule':{'code':'output_truncated','source_duration_seconds':source_duration,
                    'result_duration_seconds':result_duration,'shortfall_seconds':shortfall,
                    'threshold_seconds':MAX_TRUNCATION_SECONDS,
                    'reason':'输出视频较输入视频短至少一秒；按协议各维及总分记零，未调用评分 API。'}}


def summarize(records):
    def aggregate(rows):
        ok=[r for r in rows if r['status']=='success']; rules=[r for r in ok if r['scoring'].get('rule')]
        known=[r['scoring']['overall_score'] for r in ok if r['scoring']['overall_score'] is not None]
        dims={}
        for d in DIMENSIONS:
            vals=[r['scoring']['dimensions'][d] for r in ok if r['scoring']['dimensions'][d] is not None]
            dims[d]={'mean_score':sum(vals)/len(vals) if vals else None,'scored_samples':len(vals),
                     'unscored_samples':len(ok)-len(vals),'max_score':10 if d in TRYON_DIMENSIONS else 5}
        return {'total':len(rows),'api_success':len(ok)-len(rules),'api_error':len(rows)-len(ok),
                'rule_scored':len(rules),'overall_scored':len(known),'unscored':len(ok)-len(known),
                'mean_overall_score':sum(known)/len(known) if known else None,'dimensions':dims,
                'complete_ids':[r['annotation_id'] for r in ok if r['scoring']['overall_score'] is not None],
                'expected_events':sum(r['expected_events'] for r in rows),
                'scored_events':sum(r['scoring']['scored_events'] for r in ok)}
    return {'protocol':PROTOCOL_ID,'weights':WEIGHTS,'tryon_weights':TRYON_WEIGHTS,**aggregate(records),
            'by_group':{g:aggregate([r for r in records if r['group']==g]) for g in GROUPS}}
