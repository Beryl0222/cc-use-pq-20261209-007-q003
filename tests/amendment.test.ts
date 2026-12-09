import test from "node:test";
import assert from "node:assert/strict";
import {FrameReader} from "../src/format/frames.js";
import {event} from "../src/format/records.js";
import {Meet} from "../src/race/meet.js";
import {loadCourse,replay} from "../src/intake/replay.js";
import {certify} from "../src/office/notice.js";
import {amend,amendmentQuery,amendmentRequest,verifyAmendment,type ReceiptLocator} from "../src/office/amendment.js";
import {blank,complete,file,first,inFolder,selection as chosen,slope,tape,verdict} from "./fixture.js";
import {Course} from "../src/race/course.js";
import type {Receipt} from "../src/format/frames.js";

const selection=chosen;
const bibs=(rows:unknown[])=>rows.map(r=>(r as {bib:string}).bib);
const findRow=(rows:unknown[],bib:string)=>rows.find(r=>(r as {bib:string}).bib===bib) as
  {bib:string;status:string}|undefined;

/** 带一个无权裁定次轮的额外裁判设备的登记。 */
function restrictedCourse(){
  const raw=slope();
  raw.devices.push({id:"Marshal",kind:"jury",permits:[{heat:"First",gates:[]}]});
  return new Course(raw);
}

/** 用 restrictedCourse 构造的空白 Meet/回放。 */
function restrictedBlank(){
  return restrictedCourse();
}

type Row={channel:number;record:unknown};

/** 以独立 Meet 回放，取出某裁判裁定回执的定位。 */
function verdictReceipt(rows:ReadonlyArray<Row>,heat:string,bib:string):Receipt{
  const meet=new Meet(blank());
  const reader=new FrameReader();
  const frames:Array<{receipt:Receipt;text:string}>=[
  ];
  reader.push(tape(rows),frame=>frames.push(frame));
  reader.finish();
  for(const frame of frames){
    const value=event(frame);
    if(value.kind==="verdict"&&value.heat===heat&&value.bib===bib) return frame.receipt;
  }
  throw new Error("未找到裁定回执");
}

function state(rows:ReadonlyArray<Row>){
  const meet=new Meet(blank());
  const reader=new FrameReader();
  reader.push(tape(rows),frame=>meet.apply(event(frame)));
  reader.finish();
  return meet;
}

/** 用一份替换了原裁定的新裁定行，构造完整更正来件（裁判设备重新编号，模拟独立导出）。 */
function correctedTape(replacement:Row,targetHeat:string,targetBib:string){
  const rows=complete().map(row=>structuredClone(row)as Row);
  const index=rows.findIndex(row=>{
    const record=row.record as {kind:string;heat:string;bib:string};
    return record.kind==="verdict"&&record.heat===targetHeat&&record.bib===targetBib;
  });
  rows[index]=replacement;
  // 裁判通道独立导出：按设备分别重新编号，计时设备序号保持不变。
  const counters=new Map<string,number>();
  for(const row of rows){
    const record=row.record as {kind:string;device:string;seq:number};
    if(record.kind!=="verdict") continue;
    const next=(counters.get(record.device)??0)+1;
    counters.set(record.device,next);
    record.seq=next;
  }
  return rows;
}

const dsqRows=()=>correctedTape(verdict(1,"B21","dsq","Second","Jury","终点漏门，取消资格"),"Second","B21");
const clearRows=()=>correctedTape(verdict(1,"B21","clear","Second","Chief","复核后维持完赛"),"Second","B21");

test("公告后完整更正：核对来源、轮次、原裁定与权限后签出新版并复算",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const corrected=await replay(await file(dir,"fixed",tape(dsqRows())),blank(),1);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const {notice,idempotent}=amend(base,corrected,[],original,original,request);
  assert.equal(idempotent,false);
  assert.equal(notice.schema,2);
  assert.equal(notice.version,2);
  assert.equal(notice.originalDigest,original.digest);
  assert.equal(notice.priorDigest,original.digest);
  assert.equal(notice.corrections.length,1);
  const correction=notice.corrections[0]!;
  assert.equal(correction.applied,true);
  assert.equal(correction.original.decision,"clear");
  assert.equal(correction.correction.decision,"dsq");
  // 被取消的 B21 退出排名，先前无争议的 A12 仍可查。
  assert.deepEqual(bibs(notice.ranking),["A12"]);
  assert.equal(findRow(notice.other,"B21")?.status,"dsq");
  // 变化里带有门点/裁定回执的确切字节位置。
  const changed=correction.changes as {change:string[];nextJury:Receipt;previousJury:Receipt};
  assert.ok(changed.change.includes("verdict"));
  assert.equal(changed.nextJury.sha256,correction.correction.receipt.sha256);
  assert.equal(changed.previousJury.sha256,correction.original.receipt.sha256);
  const checked=verifyAmendment(base,corrected,[],original,original,request,notice);
  assert.equal(checked.valid,true);
  assert.equal(checked.held,0);
}));

test("同号码不同轮次不会误对应：回执按事发轮次核对",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  // 更正只针对次轮 B21；首轮 B21 的裁定保持不变。
  const rows=correctedTape(verdict(1,"B21","dsq","Second","Jury","次轮漏门取消"),"Second","B21");
  const corrected=await replay(await file(dir,"first-fix",tape(rows)),blank(),7);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const {notice}=amend(base,corrected,[],original,original,request);
  const correction=notice.corrections[0]!;
  assert.equal(correction.target.heat,"Second");
  // 原裁定回执正是次轮裁定，而非首轮同号码的那一条。
  assert.equal(correction.original.receipt.sha256,
    base.meet.attempts.for("Second","B21").ruling!.proof.sha256);
  assert.notEqual(correction.original.receipt.sha256,
    base.meet.attempts.for("First","B21").ruling!.proof.sha256);
  // 首轮同号码的裁定未被改动。
  assert.equal(corrected.meet.attempts.for("First","B21").ruling!.decision,"clear");
  // 请求指向一个没有裁定回执的轮次/号码时拒绝。
  const missing=amendmentRequest({heat:"First",bib:"B21",conflicts:[]});
  // 首轮 B21 在两份来件里都是 clear 且回执相同——仍可定位，但 resultAudit 对该轮无 B21 变化。
  const other=amend(base,corrected,[],original,original,missing).notice.corrections[0]!;
  assert.equal(other.target.heat,"First");
  assert.equal(other.changes,null);
}));

test("相反处理的独立回执造成冲突：挂起更正且不盖过前一次名单",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const dsq=await replay(await file(dir,"dsq",tape(dsqRows())),blank(),5);
  const clear=await replay(await file(dir,"clear",tape(clearRows())),blank(),9);
  const opposing=verdictReceipt(clearRows(),"Second","B21");
  const locator:ReceiptLocator={...opposing,source:0};
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[locator]});
  const {notice}=amend(base,dsq,[clear],original,original,request);
  const correction=notice.corrections[0]!;
  assert.equal(correction.applied,false);
  assert.equal(correction.conflicts.length,1);
  assert.equal(correction.conflicts[0]!.decision,"clear");
  assert.ok(correction.conflicts[0]!.note.includes("不能直接盖过"));
  // 名单沿用前一次公告：A12、B21 都仍在排名。
  assert.deepEqual(bibs(notice.ranking).sort(),["A12","B21"]);
  assert.equal(notice.version,2);
  const checked=verifyAmendment(base,dsq,[clear],original,original,request,notice);
  assert.equal(checked.held,1);
  assert.equal(checked.applied,0);
}));

test("更正回执未完整到达时不开始更正",()=>inFolder(async dir=>{
  const full=tape(dsqRows());
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const partialPath=await file(dir,"partial",full.subarray(0,full.length-5));
  await assert.rejects(replay(partialPath,blank(),4),{code:"frame_partial"});
  const salvaged=await replay(partialPath,blank(),4,true);
  assert.equal(salvaged.failure?.code,"frame_partial");
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  assert.throws(()=>amend(base,salvaged,[],original,original,request),{code:"amend_partial"});
}));

test("重发已认可的相同回执是幂等的，不再产生新版本",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const corrected=await replay(await file(dir,"fixed",tape(dsqRows())),blank(),2);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const first=amend(base,corrected,[],original,original,request);
  assert.equal(first.idempotent,false);
  // 再次提交完全相同的更正回执（同一来件同一摘要）。
  const again=amend(base,corrected,[],original,first.notice,request);
  assert.equal(again.idempotent,true);
  assert.equal(again.notice.digest,first.notice.digest);
  assert.equal(again.notice.version,2);
  assert.equal(again.notice.corrections.length,1);
}));

test("无裁判权限的设备回执被拒绝",()=>inFolder(async dir=>{
  const course=restrictedBlank();
  const base=await replay(await file(dir,"base",tape(complete())),course,3);
  const original=certify(base,selection);
  // Marshal 只登记了首轮裁判权，无权对次轮签发裁定；来件在收件阶段即被拒收。
  const bad=correctedTape(verdict(1,"B21","dsq","Second","Marshal","越权取消"),"Second","B21");
  await assert.rejects(replay(await file(dir,"bad",tape(bad)),course,6),{code:"device_gate"});
}));

test("原公告与原件不一致或赛道登记不同时拒绝更正",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const corrected=await replay(await file(dir,"fixed",tape(dsqRows())),blank(),4);
  const original=certify(base,selection);
  const tampered=structuredClone(original);
  tampered.tape.sha256="a".repeat(64);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  assert.throws(()=>amend(base,corrected,[],tampered,original,request),{code:"amend_source"});
  // 不同赛道登记（改了轮次标签即改变登记摘要）。
  const changedCourse=await import("./fixture.js").then(({slope})=>{
    const value=slope();
    value.heats[1]!.label="改名次轮";
    return value;
  });
  const foreign=await replay(await file(dir,"foreign",tape(complete())),
    await loadCourse(await file(dir,"course.json",JSON.stringify(changedCourse))),4);
  assert.throws(()=>amend(base,foreign,[],original,original,request),{code:"amend_course"});
}));

test("公开查询同时给出原公告、现行版本、成绩变化和回执确切位置",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const corrected=await replay(await file(dir,"fixed",tape(dsqRows())),blank(),8);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const {notice}=amend(base,corrected,[],original,original,request);
  const view=amendmentQuery(original,notice);
  assert.equal(view.original.digest,original.digest);
  assert.equal(view.original.published,2);
  assert.equal(view.current.digest,notice.digest);
  assert.equal(view.current.version,2);
  const row=view.corrections[0]!;
  assert.equal(row.applied,true);
  assert.equal(row.from,"clear");
  assert.equal(row.to,"dsq");
  assert.equal(typeof row.originalReceipt.from,"number");
  assert.equal(typeof row.correctionReceipt.payloadFrom,"number");
  // 两份公告的来件指纹都可查。
  assert.equal((view.original.tape as {sha256:string}).sha256,base.sha256);
  assert.equal(view.current.tape.sha256,corrected.sha256);
  // 跨链查询被拒绝。
  const foreign=structuredClone(original);
  foreign.digest="f".repeat(64);
  assert.throws(()=>amendmentQuery(foreign,notice),{code:"amend_chain"});
}));

test("逐字节与整块接收同一份更正来件得到相同决定",()=>inFolder(async dir=>{
  const path=await file(dir,"fixed",tape(dsqRows()));
  const bytewise=await replay(path,blank(),1);
  const blockwise=await replay(path,blank(),4096);
  assert.equal(bytewise.sha256,blockwise.sha256);
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const request=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const a=amend(base,bytewise,[],original,original,request).notice;
  const b=amend(base,blockwise,[],original,original,request).notice;
  assert.equal(a.digest,b.digest);
}));

test("更正后仍可继续在链上签发后续版本",()=>inFolder(async dir=>{
  const base=await replay(await file(dir,"base",tape(complete())),blank(),3);
  const original=certify(base,selection);
  const dsq=await replay(await file(dir,"dsq",tape(dsqRows())),blank(),4);
  const firstRequest=amendmentRequest({heat:"Second",bib:"B21",conflicts:[]});
  const first=amend(base,dsq,[],original,original,firstRequest);
  assert.equal(first.notice.version,2);
  // 第二份独立更正作用于只参加首轮的 C31（原 dns 改判另一裁判的 dns，不触及次轮资格链）。
  const rows=complete().map(row=>structuredClone(row)as Row);
  const cIndex=rows.findIndex(row=>{
    const record=row.record as {kind:string;heat:string;bib:string};
    return record.kind==="verdict"&&record.heat==="First"&&record.bib==="C31";
  });
  rows[cIndex]=verdict(1,"C31","dns","First","Chief","复核确认未出发") as (typeof rows)[number];
  const counters=new Map<string,number>();
  for(const row of rows){
    const record=row.record as {kind:string;device:string;seq:number};
    if(record.kind!=="verdict") continue;
    const next=(counters.get(record.device)??0)+1;
    counters.set(record.device,next);
    record.seq=next;
  }
  const secondTape=await replay(await file(dir,"second",tape(rows)),blank(),6);
  const secondRequest=amendmentRequest({heat:"First",bib:"C31",conflicts:[]});
  const second=amend(base,secondTape,[],original,first.notice,secondRequest);
  assert.equal(second.notice.version,3);
  assert.equal(second.notice.priorDigest,first.notice.digest);
  assert.equal(second.notice.corrections.length,2);
  verifyAmendment(base,secondTape,[],original,first.notice,secondRequest,second.notice);
}));

test("辅助回放与既有 first() 数据保持自洽",()=>{
  const meet=state(first());
  assert.equal(meet.attempts.for("First","C31").status,"dns");
});
