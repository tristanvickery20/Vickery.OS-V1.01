"use strict";
const test=require("node:test");
const fs=require("node:fs");
const path=require("node:path");
async function runRegression(sources, runtime) {
  const passed=[];
  function eq(a,b,label=""){if(a!==b)throw Error(label+" expected "+JSON.stringify(b)+" got "+JSON.stringify(a));}
  async function check(label,fn){try{await fn();passed.push(label);}catch(err){throw Error(label+": "+err.message);}}
  function compile(path,req,env={},extra={}){const m={exports:{}};new Function("require","module","exports","process","Buffer","URLSearchParams","setTimeout","clearTimeout",sources[path])(req,m,m.exports,{env},runtime.Buffer,runtime.URLSearchParams,extra.setTimeout||runtime.setTimeout,extra.clearTimeout||runtime.clearTimeout);return m.exports;}
  const fresh=()=>compile("lib/marketingCommunication.js",()=>{throw Error("unexpected require")});
  const past=new Date(Date.now()-3*86400000).toISOString();
  const lh=["id","name","phone","status","sms_opt_in","sms_marketing_consent","last_followup_at","review_status","review_ask_sent_at","review_reminder_sent_at","client_id","job_type","booking_id","last_quote_id","status_code"];
  const rh=["id","created_at","lead_id","customer_name","phone","job_type","city","ask_sent_at","ask_channel","reminder_sent_at","review_received_at","star_rating","review_text","service_tag","city_tag","technician_tag","complaint_flag","response_status","notes"];
  const bh=["booking_id","quote_id","lead_id","status","phone","assigned_tech_id","assigned_tech_ids","booking_group_id"];
  const th=["id","created_at","updated_at","name","channel","category","body","active"];
  const row=(h,o)=>h.map(k=>String(o[k]??""));
  const lead=(o={})=>row(lh,{id:"TEST-1",name:"Synthetic Customer",phone:"2025550101",status:"Estimate Sent",sms_opt_in:"true",sms_marketing_consent:"yes",client_id:"C1",job_type:"test service",booking_id:"B1",last_quote_id:"Q1",...o});
  const review=(o={})=>row(rh,{id:"REV-TEST",lead_id:"TEST-1",ask_sent_at:past,response_status:"pending",...o});
  const booking=(o={})=>row(bh,{booking_id:"B1",quote_id:"Q1",lead_id:"TEST-1",status:"complete",phone:"2025550101",assigned_tech_id:"STAFF-1",...o});
  const crew={staffId:"STAFF-1",role:"crew",username:"tester"};
  function setup(o={}){
    const policy=fresh(), sends=[],writes=[];
    const rows={Leads:[lh,...(o.leads||[lead(o.lead)])],Reviews:[rh,...(o.reviews||[])],Bookings:[bh,...(o.bookings||[booking()])],Templates:[th,...(o.templates||[])]};
    const mock={spreadsheets:{values:{async get({range}){const tab=range.split("!")[0];if(o.readFails===tab)throw Error("synthetic read failure");if(!rows[tab])throw Error("Unexpected range "+range);return {data:{values:rows[tab]}};},async update(a){write(a)},async batchUpdate(a){write(a)},async append(a){write(a)}}}};
    function write(a){if(o.writeFails)throw Error("synthetic write failure");writes.push(a);}
    function colToLetter(i){let s="",n=i+1;while(n){s=String.fromCharCode(65+(n-1)%26)+s;n=Math.floor((n-1)/26)}return s;}
    let reviews;
    function req(n){switch(n){
      case "../lib/sheets":return {getSheetsClient:async()=>mock,colToLetter};
      case "../lib/sms":return {sendSmsDetailed:async(phone,body)=>{sends.push({phone,body});return o.outcome||{status:"accepted",providerReference:"TEST-SID"}},CREW_TEMPLATES:{},buildMessage:()=>""};
      case "../lib/staff":return {getCrewSession:()=>o.session===null?null:o.session||crew};
      case "../lib/auth":case "crypto":return {};
      case "../lib/config":return {getConfig:async()=>({google_review_url:"https://example.test/review"})};
      case "../lib/marketingSheetClient":return {marketingSpreadsheetId:()=>"test-marketing"};
      case "../lib/marketingCommunication":return policy;
      case "./reviews":return reviews;
      default:throw Error("unexpected require "+n);
    }}
    const env={CRM_SHEET_ID:"test-crm"};
    const marketing=compile("api/marketing.js",req,env);reviews=compile("api/reviews.js",req,env);
    const crewApi=compile("api/crew-auth.js",req,env);
    return {policy,marketing,reviews,crewApi,sends,writes};
  }
  async function request(handler,body={}){let status,data;const req={url:"/",headers:{},on(e,f){if(e==="data")f(JSON.stringify(body));if(e==="end")f();return this;}},res={writeHead(s){status=s},end(s){data=JSON.parse(s)}};await handler(req,res);return {status,...data};}
  const p=fresh(),body={lead_id:"TEST-1",name:"Spoofed",phone:"2025550199",job_type:"Spoofed"};
  for(const [label,overrides,kind,want] of [
    ["estimator label Estimate Sent",{},"quote_followup",true],["legacy status fallback",{status:"",status_code:"estimate_sent"},"quote_followup",true],["accepted estimate blocked",{status:"Accepted",status_code:"estimate_sent"},"quote_followup",false],["explicit false blocked",{sms_marketing_consent:"false"},"quote_followup",false],["completed review",{status:"Complete"},"review_ask",true],["invalid reminder timestamp",{status:"Complete",review_status:"asked",review_ask_sent_at:"bad"},"review_reminder",false]
  ])await check(label,()=>eq(p.selectMarketingRecipient([lh,lead(overrides)],"TEST-1",kind).ok,want));
  await check("related opt-out indexed",()=>eq(p.selectMarketingRecipient(p.prepareLeadData([lh,lead(),lead({id:"TEST-2",sms_marketing_consent:"no"})]),"TEST-1","quote_followup").status,403));
  await check("ledger review already received",()=>eq(p.reviewLedgerEligibility([rh,review({star_rating:"3"})],{id:"TEST-1"},"review_reminder").ok,false));
  await check("ledger malformed date",()=>eq(p.reviewLedgerEligibility([rh,review({ask_sent_at:"bad"})],{id:"TEST-1"},"review_reminder").ok,false));
  await check("crew incomplete group",()=>eq(p.resolveCrewReviewLead([bh,booking({booking_group_id:"G"}),booking({booking_id:"B2",booking_group_id:"G",status:"scheduled"})],[lh,lead()],"B1",crew).status,409));
  await check("crew phone conflict",()=>eq(p.resolveCrewReviewLead([bh,booking({phone:"2025550199"})],[lh,lead()],"B1",crew).status,409));
  await check("crew ambiguous linkage",()=>eq(p.resolveCrewReviewLead([bh,booking()],[lh,lead(),lead({id:"TEST-2"})],"B1",crew).status,409));
  async function hc(label,o,api,method,b,status,sends,writes,verify){await check(label,async()=>{const s=setup(o),r=await request(s[api][method],b);eq(r.status,status,JSON.stringify(r));eq(s.sends.length,sends);eq(s.writes.length,writes);if(s.sends.length){eq(s.sends[0].phone,"+12025550101");eq(s.sends[0].body.includes("Spoofed"),false);}if(verify)await verify(r,s);});}
  const completed={status:"Complete"};
  await hc("follow-up opt-out",{lead:{sms_marketing_consent:"no"}},"marketing","handleSendFollowup",body,403,0,0);
  await hc("follow-up dry run",{},"marketing","handleSendFollowup",{...body,dry_run:true},200,0,0,r=>eq(r.dry_run,true));
  await hc("follow-up accepted authoritative data",{},"marketing","handleSendFollowup",body,200,1,1,r=>eq(r.sms_sent,true));
  await hc("follow-up rejected no writes",{outcome:{status:"failed",reason:"rejected"}},"marketing","handleSendFollowup",body,502,1,0);
  await hc("unknown send blocked on retry",{outcome:{status:"unknown",reason:"outcome unknown"}},"marketing","handleSendFollowup",body,502,1,0,async(r,s)=>{eq(r.requires_review,true);eq((await request(s.marketing.handleSendFollowup,body)).status,409);eq(s.sends.length,1)});
  await hc("accepted write failure blocked on retry",{writeFails:true},"marketing","handleSendFollowup",body,500,1,0,async(r,s)=>{eq(r.sms_sent,true);eq(r.requires_review,true);eq((await request(s.marketing.handleSendFollowup,body)).status,409);eq(s.sends.length,1)});
  await hc("review request accepted",{lead:completed},"reviews","handleSendAsk",body,200,1,2);
  await hc("review request provider rejection",{lead:completed,outcome:{status:"failed",reason:"rejected"}},"reviews","handleSendAsk",body,502,1,0);
  await hc("duplicate review ledger",{lead:completed,reviews:[review()]},"reviews","handleSendAsk",body,409,0,0);
  await hc("review reminder accepted",{lead:{...completed,review_status:"asked",review_ask_sent_at:past},reviews:[review()]},"reviews","handleSendReminder",body,200,1,2);
  await hc("review reminder unknown",{lead:{...completed,review_status:"asked",review_ask_sent_at:past},reviews:[review()],outcome:{status:"unknown",reason:"outcome unknown"}},"reviews","handleSendReminder",body,502,1,0,r=>eq(r.requires_review,true));
  await hc("crew shares CRM sender",{lead:completed},"crewApi","handleCrewReviewAsk",{booking_id:"B1",phone:"2025550199"},200,1,2,r=>eq(r.sent,true));
  await hc("crew respects opt-out",{lead:{...completed,sms_marketing_consent:"no"}},"crewApi","handleCrewReviewAsk",{booking_id:"B1"},403,0,0);
  await hc("crew unauthorized assignment",{lead:completed,session:{staffId:"OTHER",role:"crew"}},"crewApi","handleCrewReviewAsk",{booking_id:"B1"},403,0,0);
  await hc("crew no session",{lead:completed,session:null},"crewApi","handleCrewReviewAsk",{booking_id:"B1"},401,0,0);
  await hc("crew review duplicate",{lead:completed,reviews:[review()]},"crewApi","handleCrewReviewAsk",{booking_id:"B1"},409,0,0);
  await hc("email template excluded",{templates:[row(th,{channel:"Email",category:"quote_followup",body:"EMAIL",active:"true"}),row(th,{channel:"SMS",category:"quote_followup",body:"SMS {first_name}",active:"true"})]},"marketing","handleSendFollowup",body,200,1,1,(r,s)=>eq(s.sends[0].body,"SMS Synthetic"));
  await check("GET follow-up queue matches policy",async()=>{const s=setup({leads:[lead(),lead({id:"TEST-2",client_id:"C2",phone:"2025550102",sms_marketing_consent:"no"})]});const r=await request(s.marketing.handleGetFollowupQueue);eq(r.status,200);const a=Object.values(r.buckets).flat();eq(a.length,2);eq(a.find(x=>x.lead_id==="TEST-1").sms_eligible,true);eq(a.find(x=>x.lead_id==="TEST-2").sms_eligible,false);});
  await check("GET review queue current schema",async()=>{const s=setup({leads:[lead(completed),lead({id:"TEST-2",client_id:"C2",phone:"2025550102",status:"Complete",sms_marketing_consent:"no"})]});const r=await request(s.reviews.handleGetReviews);eq(r.status,200);eq(r.queue.length,1);eq(r.queue[0].lead_id,"TEST-1");});
  await check("GET review pending opt-out disables reminder",async()=>{const s=setup({lead:{...completed,review_status:"asked",review_ask_sent_at:past,sms_marketing_consent:"no"},reviews:[review()]});const r=await request(s.reviews.handleGetReviews);eq(r.pending.length,1);eq(r.pending[0].reminder_eligible,false);});
  await check("GET segments consistent eligibility",async()=>{const s=setup({leads:[lead(),lead({id:"TEST-2",client_id:"C2",phone:"2025550102",status:"Complete"}),lead({id:"TEST-3",client_id:"C3",phone:"2025550103",status:"Complete",sms_marketing_consent:"no"})]});const r=await request(s.marketing.handleGetSegments);eq(r.status,200);eq(r.segments.needs_review_ask.length,1);eq(r.segments.no_sms_opt_in.length,1);eq(r.segments.stale_quote[0].sms_eligible,true);});
  await check("GET overview in-progress booked",async()=>{const s=setup({lead:{status:"In Progress"}});const r=await request(s.marketing.handleGetOverview);eq(r.status,200,JSON.stringify(r));eq(r.overview.booked_count,1);});
  await check("template read failure never sends fallback",async()=>{const s=setup({readFails:"Templates"});const r=await request(s.marketing.handleSendFollowup,body);eq(r.status,500);eq(s.sends.length,0);eq(s.writes.length,0);});
  await check("review queue storage outage is not empty success",async()=>{const s=setup({readFails:"Reviews"});eq((await request(s.reviews.handleGetReviews)).status,500);});
  await check("follow-up storage outage is not empty success",async()=>{const s=setup({readFails:"Leads"});eq((await request(s.marketing.handleGetFollowupQueue)).status,500);});
  const env={SW_SPACE_URL:"example.test",SW_PROJECT_ID:"mock",SW_API_TOKEN:"mock",SW_FROM_NUMBER:"+12025550100"};
  function transport(mode){let timeout;const https={request(options,cb){const handlers={};return {on(e,f){handlers[e]=f;return this},end(){if(mode==="error"){handlers.error(Error("network"));return}if(mode==="timeout"){timeout();return}const h={};const res={statusCode:mode==="400"?400:mode==="500"?500:201,on(e,f){h[e]=f;return this}};cb(res);if(mode==="aborted"){h.aborted();return}h.data(JSON.stringify({sid:"TEST-SID",status:mode==="failedStatus"?"failed":"queued"}));h.end()},destroy(){}}}};return compile("lib/sms.js",name=>{eq(name,"https");return https},env,{setTimeout(fn){timeout=fn;return 1},clearTimeout(){}});}
  for(const [mode,want] of [["201","accepted"],["400","failed"],["500","unknown"],["error","unknown"],["timeout","unknown"],["aborted","unknown"],["failedStatus","failed"]])await check("transport "+mode,async()=>{const result=await transport(mode).sendSmsDetailed("+12025550101","synthetic");eq(result.status,want);if(mode==="201")eq(result.providerReference,"TEST-SID");});
  await check("legacy boolean transport contract",async()=>{eq(await transport("201").sendSms("+12025550101","synthetic"),true);eq(await transport("400").sendSms("+12025550101","synthetic"),false);eq(await transport("error").sendSms("+12025550101","synthetic"),false);});
  await check("missing provider config never transmits",async()=>{const sms=compile("lib/sms.js",()=>({request(){throw Error("must not call")}}),{});eq((await sms.sendSmsDetailed("+12025550101","synthetic")).status,"failed");});
  await check("original 15 policy tests",()=>{let count=0;compile("test/marketing-communication.test.js",name=>name==="node:test"?((label,fn)=>{fn();count++}):name==="node:assert/strict"?{equal:eq}:name==="../lib/marketingCommunication"?fresh():null);eq(count,15);});
  return passed;
}
const files=["lib/marketingCommunication.js","lib/sms.js","api/marketing.js","api/reviews.js","api/crew-auth.js","api/templates.js","pages/js/crm-marketing.js","pages/js/crew.js","test/marketing-communication.test.js"];
const sources=Object.fromEntries(files.map(file=>[file,fs.readFileSync(path.join(__dirname,"..",file),"utf8")]));
test("Phase 1.1 isolated regressions",async()=>{const passed=await runRegression(sources,{Buffer,URLSearchParams,setTimeout,clearTimeout});console.log(passed.length+" regression groups passed");});
