"use strict";
// Shared policy for manual marketing SMS; does not schedule or deliver messages.
function normalize(value) { return String(value ?? "").trim().toLowerCase(); }

function normalizeStatus(value) { return normalize(value).replace(/[\s-]+/g, "_"); }
function leadStatus(record) { return normalizeStatus(record.status || record.status_code); }

function usPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "";
}

const uncertainRecipients = new Set();
function markMarketingUncertain(phone) { if (phone) uncertainRecipients.add(phone); }
function prepareLeadData(values) {
  const headers = (values[0] || []).map(h => String(h || "").trim());
  const byId = new Map(), deniedPhones = new Set(), deniedClients = new Set();
  const yes = v => ["true","yes","1"].includes(normalize(v));
  const no = v => ["false","no","0"].includes(normalize(v));
  for (const row of values.slice(1)) {
    const record = Object.fromEntries(headers.map((h,i)=>[h,String(row[i] ?? "").trim()]));
    for (const id of new Set([record.id,record.lead_id].filter(Boolean))) {
      if (!byId.has(id)) byId.set(id,[]);
      byId.get(id).push(record);
    }
    if (no(record.sms_opt_in) || no(record.sms_marketing_consent) || yes(record.sms_opt_out) || yes(record.do_not_contact)) {
      const phone = usPhone(record.phone);
      if (phone) deniedPhones.add(phone);
      if (record.client_id) deniedClients.add(record.client_id);
    }
  }
  return {headers,byId,deniedPhones,deniedClients};
}
function selectMarketingRecipient(values, leadId, kind, now = Date.now()) {
  const deny = (status, error) => ({ ok: false, status, error });
  const {headers,byId,deniedPhones,deniedClients} = Array.isArray(values) ? prepareLeadData(values) : values;
  const id = String(leadId ?? "").trim();
  if (!id) return deny(400, "lead_id required");
  const matches = byId.get(id) || [];
  if (matches.length !== 1) return deny(matches.length ? 409 : 404, "Lead missing or ambiguous");
  const lead = matches[0];
  if (!lead.id) return deny(409, "Lead has no canonical ID");
  const phone = usPhone(lead.phone);
  if (!phone) return deny(409, "No valid stored US phone number");
  if (uncertainRecipients.has(phone)) return deny(409, "Prior SMS outcome unknown; verify before retrying");
  const yes = v => ["true", "yes", "1"].includes(normalize(v));
  if (!yes(lead.sms_opt_in) || !yes(lead.sms_marketing_consent))
    return deny(403, "Explicit SMS and marketing consent are required");
  if (deniedPhones.has(phone) || (lead.client_id && deniedClients.has(lead.client_id)))
    return deny(403, "A related customer record indicates an opt-out");
  const states = [leadStatus(lead)].filter(Boolean);
  const reviewState = normalize(lead.review_status);
  const complete = ["complete", "completed", "paid", "closed", "invoiced"];
  const quoted = ["quoted", "estimate_sent", "awaiting_response"];
  if (kind === "quote_followup") {
    if (!states.length || states.some(s => !quoted.includes(s))) return deny(409, "Lead does not have an outstanding estimate");
    if (!headers.includes("last_followup_at")) return deny(409, "Follow-up tracking field is missing");
    if (lead.last_followup_at) {
      const last = Date.parse(lead.last_followup_at);
      if (!Number.isFinite(last) || now - last < 86400000) return deny(409, "Follow-up already sent within 24 hours or timestamp needs review");
    }
  } else if (kind === "review_ask" || kind === "review_reminder") {
    if (!["review_status", "review_ask_sent_at", "review_reminder_sent_at"].every(field => headers.includes(field))) return deny(409, "Review tracking fields are missing");
    if (!states.length || states.some(s => !complete.includes(s))) return deny(409, "Job is not complete");
    if (kind === "review_ask" && ((reviewState && reviewState !== "none") || lead.review_ask_sent_at || lead.review_reminder_sent_at))
      return deny(409, "Review request already recorded");
    if (kind === "review_reminder") {
      const asked = Date.parse(lead.review_ask_sent_at);
      if (reviewState !== "asked" || lead.review_reminder_sent_at || !Number.isFinite(asked) || now - asked < 172800000)
        return deny(409, "Review reminder is not eligible");
    }
  } else return deny(400, "Unsupported marketing communication type");
  return { ok: true, phone, lead };
}

async function loadMarketingRecipient(sheets, spreadsheetId, leadId, kind) {
  if (!spreadsheetId) throw new Error("CRM_SHEET_ID is not configured");
  const response = await sheets.spreadsheets.values.get({ spreadsheetId, range: "Leads!A:ZZ" });
  return selectMarketingRecipient(response.data.values || [], leadId, kind);
}

let sending = false;
function serializeMarketingSend(handler) {
  return async function(req, res, ...args) {
    if (sending) {
      res.writeHead(409, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({ok:false, sms_sent:false, error:"Another marketing send is in progress; try again later"}));
    }
    sending = true;
    try { return await handler(req, res, ...args); }
    finally { sending = false; }
  };
}

// Use the same ledger gate in list views and send endpoints.
function prepareReviewData(values) {
  const headers = (values[0] || []).map(h => String(h || "").trim());
  const indexes = Object.fromEntries(["id","lead_id","complaint_flag","ask_sent_at","reminder_sent_at","review_received_at"].map(field => [field, headers.indexOf(field)]));
  const byLead = new Map();
  values.slice(1).forEach((row,i)=>{const id=String(row[indexes.lead_id] || "").trim(); if(!id)return; if(!byLead.has(id))byLead.set(id,[]); byLead.get(id).push({row,number:i+2});});
  return {headers,indexes,byLead};
}
function reviewLedgerEligibility(values, lead, kind, now = Date.now()) {
  const deny = error => ({ok:false, status:409, error});
  const {headers,indexes,byLead}=Array.isArray(values)?prepareReviewData(values):values;
  if (Object.values(indexes).some(i => i < 0)) return deny("Review history fields are missing");
  const ids = [lead.id, lead.lead_id].filter(Boolean);
  const related = [...new Set(ids.flatMap(id=>byLead.get(id)||[]))];
  if (related.some(entry => ["true","yes","1"].includes(normalize(entry.row[indexes.complaint_flag])))) return deny("Review requires manual assessment");
  if (kind === "review_ask") {
    if (related.length) return deny("A review record already exists for this job; reconcile it before sending");
  } else if (kind === "review_reminder") {
    const item = related[0];
    const asked = Date.parse(item?.row[indexes.ask_sent_at]);
    const starIndex = headers.indexOf("star_rating"), textIndex = headers.indexOf("review_text");
    if (related.length !== 1 || !String(item?.row[indexes.id] || "").trim() || !Number.isFinite(asked) || now-asked < 172800000 ||
        item.row[indexes.reminder_sent_at] || item.row[indexes.review_received_at] || (starIndex >= 0 && item.row[starIndex]) || (textIndex >= 0 && item.row[textIndex]))
      return deny("Review ledger does not permit a reminder");
  } else return deny("Unsupported review type");
  return {ok:true, headers, related, reminderIndex:indexes.reminder_sent_at};
}
function reviewEligibility(leadValues, reviewValues, leadId, kind, now = Date.now()) {
  const recipient = selectMarketingRecipient(leadValues,leadId,kind,now);
  return recipient.ok ? reviewLedgerEligibility(reviewValues,recipient.lead,kind,now) : recipient;
}
// Resolve a crew request using stored booking links, not browser phone/name.
function resolveCrewReviewLead(bookingValues, leadValues, bookingId, session) {
  const deny = (status,error) => ({ok:false,status,error});
  if (!session || !session.staffId) return deny(401,"Crew session required");
  const objects = values => {
    const headers = (values[0] || []).map(h=>String(h || "").trim());
    return values.slice(1).map(row=>Object.fromEntries(headers.map((h,i)=>[h,String(row[i] ?? "").trim()])));
  };
  const id = String(bookingId ?? "").trim();
  if (!id) return deny(400,"booking_id required");
  const bookings = objects(bookingValues);
  const found = bookings.filter(row=>row.booking_id===id);
  if (found.length !== 1) return deny(found.length ? 409 : 404,"Booking missing or ambiguous");
  const booking = found[0];
  const done = ["complete","completed","paid","closed","invoiced"];
  if (!done.includes(normalizeStatus(booking.status))) return deny(409,"Booking is not complete");
  if (booking.booking_group_id && bookings.some(row=>row.booking_group_id===booking.booking_group_id && !done.includes(normalizeStatus(row.status)))) return deny(409,"Not all booking segments are complete");
  const split = value => {
    if (!value) return [];
    try { const parsed=JSON.parse(value); if(Array.isArray(parsed)) return parsed.flatMap(split); } catch {}
    return String(value).split(/[|,;]/).map(normalize).filter(Boolean);
  };
  if (!["owner","admin"].includes(normalize(session.role))) {
    const assignedIds = [...split(booking.assigned_tech_id),...split(booking.assigned_tech_ids)];
    const aliases = [session.staffId,session.username].map(normalize).filter(Boolean);
    if (!assignedIds.some(id=>aliases.includes(id))) return deny(403,"Crew assignment cannot be verified; ask the office to send the review request");
  }
  const leads = objects(leadValues);
  const matches = leads.filter(row => (booking.lead_id && (row.id===booking.lead_id || row.lead_id===booking.lead_id)) ||
    row.booking_id===id || (booking.quote_id && (row.last_quote_id===booking.quote_id || row.id===booking.quote_id)));
  if (matches.length !== 1 || !matches[0].id) return deny(409,"Booking-to-lead link is missing or ambiguous");
  const lead = matches[0];
  if (booking.lead_id && ![lead.id,lead.lead_id].includes(booking.lead_id)) return deny(409,"Booking-to-lead link conflicts");
  const phone = usPhone(lead.phone);
  if (!phone || (booking.phone && usPhone(booking.phone)!==phone)) return deny(409,"Stored booking and lead phone numbers conflict");
  return {ok:true,leadId:lead.id,phone};
}
async function getActiveSmsTemplate(sheets, spreadsheetId, category) {
  const response = await sheets.spreadsheets.values.get({spreadsheetId,range:"Templates!A:H"});
  const values = response.data.values || [];
  const headers = (values[0] || []).map(h=>String(h || "").trim());
  if (!["channel","category","body","active"].every(field=>headers.includes(field))) throw Error("SMS template schema unavailable");
  for (const row of values.slice(1)) {
    const template=Object.fromEntries(headers.map((key,i)=>[key,String(row[i] ?? "").trim()]));
    if (template.category===category && normalize(template.active)==="true" && normalize(template.channel)==="sms" && template.body) return template;
  }
  return null;
}
module.exports = { getActiveSmsTemplate, resolveCrewReviewLead, prepareLeadData, prepareReviewData, markMarketingUncertain, selectMarketingRecipient, loadMarketingRecipient, serializeMarketingSend, normalizeStatus, leadStatus, reviewLedgerEligibility, reviewEligibility };
