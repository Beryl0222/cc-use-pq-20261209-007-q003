import {type Replayed} from "../intake/replay.js";
import {type Receipt,requireThat} from "../format/frames.js";
import {entries,fields,key} from "../format/records.js";
import {seal} from "../intake/proof.js";
import {heatResults,overall} from "../race/standings.js";
import {resultAudit} from "./steward.js";
import {type Selection} from "./notice.js";

/** 一份独立裁判回执的定位描述（字节区间左闭右开，按原件从零计）。 */
export interface ReceiptLocator {
  from:number;
  to:number;
  payloadFrom:number;
  payloadTo:number;
  channel:number;
  sha256:string;
  /** 在冲突来件清单中的序号（从 0 开始）。 */
  source:number;
}

export interface AmendmentRequest {
  heat:string;
  bib:string;
  conflicts:ReceiptLocator[];
}

export interface Correction {
  target:{heat:string;bib:string};
  original:{receipt:Receipt;decision:string};
  correction:{receipt:Receipt;decision:string;reason:string;official:string};
  conflicts:Array<{receipt:Receipt;decision:string;official:string;source:number;note:string}>;
  applied:boolean;
  changes:unknown;
}

export interface AmendedNotice {
  schema:2;
  meet:string;
  oldTape:{length:number;sha256:string};
  tape:{length:number;sha256:string};
  register:string;
  selected:Selection;
  originalDigest:string;
  priorDigest:string;
  version:number;
  corrections:Correction[];
  ranking:unknown[];
  other:unknown[];
  blockers:unknown[];
  digest:string;
}

export const conflictNote="存在另一份对同一原裁定给出相反处理的独立回执；相冲突的处理不能直接盖过前一次公告，本更正暂不生效。";

export function amendmentRequest(raw:unknown):AmendmentRequest{
  const row=fields(raw,["heat","bib","conflicts"]);
  return {heat:key(row.heat),bib:key(row.bib),conflicts:entries(row.conflicts,32).map(item=>locate(item))};
}

function locate(raw:unknown):ReceiptLocator{
  const row=fields(raw,["from","to","payloadFrom","payloadTo","channel","sha256","source"]);
  requireThat(typeof row.sha256==="string"&&/^[0-9a-f]{64}$/.test(row.sha256),"digest",0,"回执摘要格式不正确");
  for(const name of ["from","to","payloadFrom","payloadTo","channel","source"] as const){
    requireThat(typeof row[name]==="number"&&Number.isSafeInteger(row[name]),"number",0,"回执位置须为整数："+name);
  }
  const channel=row.channel as number;
  const source=row.source as number;
  requireThat(channel>=1&&channel<=3&&source>=0,"number",0,"回执通道或来源序号越界");
  return {
    from:row.from as number,to:row.to as number,payloadFrom:row.payloadFrom as number,
    payloadTo:row.payloadTo as number,channel,
    sha256:row.sha256 as string,source
  };
}

function sameLocator(a:Receipt,b:ReceiptLocator){
  return a.from===b.from&&a.to===b.to&&a.payloadFrom===b.payloadFrom&&a.payloadTo===b.payloadTo&&
    a.channel===b.channel&&a.sha256===b.sha256;
}

/** 在一份完整来件里核对回执定位，返回实际接收的裁判记录。 */
function resolve(replay:Replayed,locator:ReceiptLocator){
  const hit=replay.meet.history().find(row=>sameLocator(row.proof,locator));
  requireThat(hit,"proof_unreceived",locator.from,"没有相应已接收记录");
  requireThat(hit.proof.channel===2,"amend_channel",locator.from,"更正回执须来自裁判通道");
  return hit;
}

/** 找到某轮某号码当前生效的裁判裁定回执。 */
function rulingAt(replay:Replayed,heat:string,bib:string,at:number){
  const run=replay.meet.attempts.for(heat,bib);
  requireThat(run.ruling,"amend_target",at,"该轮该号码没有可对应的裁判裁定回执");
  const receipt=run.ruling!.proof;
  const record=replay.meet.history().find(row=>row.proof.from===receipt.from&&row.proof.sha256===receipt.sha256);
  requireThat(record&&record.heat===heat&&record.kind==="verdict","amend_target",receipt.from,
    "裁定回执未能在来件中核对到对应轮次");
  return {record:record!,ruling:run.ruling!};
}

function isAmended(raw:unknown):raw is AmendedNotice{
  return typeof raw==="object"&&raw!==null&&(raw as {schema?:unknown}).schema===2;
}

function recompute(replay:Replayed,selected:Selection){
  if(selected.heat){
    const results=heatResults(replay.meet,selected.heat,selected.group??undefined);
    return {ranking:results.ranking,other:results.other,
      blockers:results.other.filter(row=>!["dns","dnf","dsq"].includes(row.status))};
  }
  const results=overall(replay.meet,selected.group??undefined);
  return {ranking:results.ranking,other:results.other,blockers:results.blockers};
}

/**
 * 在公告已张贴之后办理一次更正。
 * 仅当回执来源、事发轮次、原裁定与裁判权限都能核对，且来件完整时才签出新公告。
 * 相冲突的独立回执使本次更正挂起，不盖过前一次公告；重复签回相同回执不产生新版本。
 * @param conflicts 每份给出相反处理的独立完整来件（与更正请求中的 source 对应）。
 */
export function amend(oldReplay:Replayed,newReplay:Replayed,conflicts:Replayed[],
  original:unknown,prior:unknown,request:AmendmentRequest):{notice:AmendedNotice;idempotent:boolean}{
  requireThat(!oldReplay.failure&&!newReplay.failure&&conflicts.every(tape=>!tape.failure),
    "amend_partial",newReplay.through,"更正回执尚未完整到达，不能开始更正");
  const sameRegister=[oldReplay,newReplay,...conflicts].every(tape=>
    tape.meet.course.digest===oldReplay.meet.course.digest);
  requireThat(sameRegister,"amend_course",0,"更正须使用同一份赛道登记");

  const originalNotice=original as Record<string,unknown>;
  requireThat(originalNotice.schema===1,"amend_original",0,"原公告格式不符");
  const originalTape=originalNotice.tape as {sha256:string;length:number};
  requireThat(originalTape&&originalTape.sha256===oldReplay.sha256&&originalTape.length===oldReplay.bytes,
    "amend_source",0,"原公告所指的计时来件与提供的原件不一致");
  requireThat(typeof originalNotice.digest==="string","amend_original",0,"原公告缺少签发摘要");
  const originalDigest=originalNotice.digest as string;
  const selected=originalNotice.selected as Selection;

  const priorIsAmended=isAmended(prior);
  const chain:Correction[]=priorIsAmended?structuredClone(prior.corrections)as Correction[]:[];
  const priorDigest=priorIsAmended?prior.digest:originalDigest;
  if(priorIsAmended){
    requireThat(prior.originalDigest===originalDigest&&prior.register===newReplay.meet.course.digest,
      "amend_chain",0,"前一公告与本次更正不属同一公告链或登记");
  }

  const {heat,bib}=request;
  newReplay.meet.course.heat(heat,0);
  newReplay.meet.course.skier(bib,0);

  const base=rulingAt(oldReplay,heat,bib,0);
  const corrected=rulingAt(newReplay,heat,bib,0);
  const originalRuling=base.ruling;
  const correctionRuling=corrected.ruling;
  // 裁判权限：更正设备须为该轮已登记裁判，且回执确为该轮该号码的裁定。
  newReplay.meet.course.instrument(corrected.record.device,heat,"jury",undefined,correctionRuling.proof.from);

  // 重发已认可的相同回执不会再次改变公告版本。
  const already=chain.find(item=>item.correction.receipt.sha256===correctionRuling.proof.sha256);
  if(already){
    return {notice:(priorIsAmended?prior:originalNotice)as AmendedNotice,idempotent:true};
  }

  // 另一份独立回执对同一原裁定给出相反处理时，记录冲突并挂起，不盖过前一次。
  const conflictRows=request.conflicts.map(locator=>{
    requireThat(locator.source<conflicts.length,"amend_source",locator.from,"冲突回执来源序号没有对应来件");
    const tape=conflicts[locator.source]!;
    const record=resolve(tape,locator);
    requireThat(record.heat===heat,"amend_target",locator.from,
      "冲突回执须针对同一轮次同一号码的原裁定");
    const run=tape.meet.attempts.for(heat,bib);
    requireThat(run.ruling&&run.ruling.proof.sha256===record.proof.sha256,
      "amend_target",locator.from,"冲突回执没有对应到该号码的裁定");
    // 冲突回执同样须来自有该轮权限的裁判。
    tape.meet.course.instrument(record.device,heat,"jury",undefined,record.proof.from);
    return {receipt:record.proof,decision:run.ruling!.decision,official:record.device,
      source:locator.source,note:conflictNote};
  });
  const opposed=conflictRows.some(item=>item.decision!==correctionRuling.decision);

  const changes=resultAudit(oldReplay,newReplay,heat).changes.find(row=>row.bib===bib)??null;
  const correction:Correction={
    target:{heat,bib},
    original:{receipt:originalRuling.proof,decision:originalRuling.decision},
    correction:{receipt:correctionRuling.proof,decision:correctionRuling.decision,
      reason:correctionRuling.reason,official:correctionRuling.official},
    conflicts:conflictRows,
    applied:!opposed,
    changes
  };

  const baseVersion=priorIsAmended?prior.version:1;
  // 无冲突时以更正后来件复算的现行名单签出新版本；冲突挂起时沿用前一公告名单，先前无争议的选手仍可查。
  const recomputed=opposed
    ?{ranking:(priorIsAmended?prior.ranking:originalNotice.ranking)as unknown[],
      other:(priorIsAmended?prior.other:originalNotice.other)as unknown[],
      blockers:(priorIsAmended?prior.blockers:originalNotice.blockers)as unknown[]}
    :recompute(newReplay,selected);

  const next:Omit<AmendedNotice,"digest">={
    schema:2,
    meet:newReplay.meet.course.meet,
    oldTape:{length:oldReplay.bytes,sha256:oldReplay.sha256},
    tape:{length:newReplay.bytes,sha256:newReplay.sha256},
    register:newReplay.meet.course.digest,
    selected,
    originalDigest,
    priorDigest,
    version:baseVersion+1,
    corrections:[...chain,correction],
    ranking:recomputed.ranking,
    other:recomputed.other,
    blockers:recomputed.blockers
  };
  return {notice:{...next,digest:seal(next)},idempotent:false};
}

/** 用原件、更正来件与更正请求回读复算公告。 */
export function verifyAmendment(oldReplay:Replayed,newReplay:Replayed,conflicts:Replayed[],
  original:unknown,prior:unknown,request:AmendmentRequest,notice:AmendedNotice){
  requireThat(notice.schema===2,"amend_notice",0,"更正公告格式不符");
  const expected=amend(oldReplay,newReplay,conflicts,original,prior,request).notice;
  const {digest,...data}=notice;
  requireThat(typeof digest==="string"&&digest===seal(data)&&digest===expected.digest&&
    JSON.stringify(expected)===JSON.stringify(notice),"amend_digest",0,"更正公告内容无法复算");
  return {valid:true,digest:expected.digest,version:notice.version,
    applied:notice.corrections.filter(c=>c.applied).length,
    held:notice.corrections.filter(c=>!c.applied).length,published:notice.ranking.length};
}

/** 公开查询：同时给出原公告与现行更正公告，并标明成绩变化与回执确切位置。 */
export function amendmentQuery(original:unknown,notice:AmendedNotice){
  const originalNotice=original as Record<string,unknown>;
  requireThat(notice.schema===2&&notice.originalDigest===(originalNotice.digest as string),
    "amend_chain",0,"更正公告与原公告不属于同一公告链");
  return {
    original:{
      digest:originalNotice.digest,
      tape:originalNotice.tape,
      reference:(originalNotice.selected as Selection).reference,
      published:(originalNotice.ranking as unknown[]).length
    },
    current:{
      digest:notice.digest,
      version:notice.version,
      tape:notice.tape,
      priorDigest:notice.priorDigest,
      published:notice.ranking.length
    },
    corrections:notice.corrections.map(correction=>({
      target:correction.target,
      applied:correction.applied,
      from:correction.original.decision,
      to:correction.correction.decision,
      originalReceipt:correction.original.receipt,
      correctionReceipt:correction.correction.receipt,
      conflicts:correction.conflicts,
      changed:correction.changes
    })).sort((a,b)=>a.correctionReceipt.from-b.correctionReceipt.from)
  };
}
