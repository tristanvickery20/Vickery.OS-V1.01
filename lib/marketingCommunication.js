"use strict";
// Shared policy for manual marketing SMS; does not schedule or deliver messages.
function normalize(value) { return String(value ?? "").trim().toLowerCase(); }

function usPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "";
}

function selectMarketingRecipient(values, leadId, kind, now = Date.now()) {
  const deny = (status, error) => ({ ok: false, status, error });
  const headers = (values[0] || []).map(h => String(h || "").trim());
  const records = values.slice(1).map(row => Object.fromEntries(headers.map((h, i) => [h, String(row[i] ?? "").trim()])));
  const id = String(leadId ?? "").trim();
  if (!id) return deny(400, "lead_id required");
  const matches = records.filter(r => r.id === id || r.lead_id === id);
  if (matches.length !== 1) return deny(matches.length ? 409 : 404, "Lead missing or ambiguous");
  const lead = matches[0];
  if (!lead.id) return deny(409, "Lead has no canonical ID");
  const phone = usPhone(lead.phone);
  if (!phone) return deny(409, "No valid stored US phone number");
  const yes = v => ["true", "yes", "1"].includes(normalize(v));
  const no = v => ["false", "no", "0"].includes(normalize(v));
  if (!yes(lead.sms_opt_in) || !yes(lead.sms_marketing_consent))
    return deny(403, "Explicit SMS and marketing consent are required");
  if (records.some(r => (usPhone(r.phone) === phone || (lead.client_id && r.client_id === lead.client_id)) &&
      (no(r.sms_opt_in) || no(r.sms_marketing_consent) || yes(r.sms_opt_out) || yes(r.do_not_contact))))
    return deny(403, "A related customer record indicates an opt-out");
  const states = [normalize(lead.status), normalize(lead.status_code)].filter(Boolean);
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
  return async function(req, res) {
    if (sending) {
      res.writeHead(409, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({ok:false, sms_sent:false, error:"Another marketing send is in progress; try again later"}));
    }
    sending = true;
    try { return await handler(req, res); }
    finally { sending = false; }
  };
}

module.exports = { selectMarketingRecipient, loadMarketingRecipient, serializeMarketingSend };
