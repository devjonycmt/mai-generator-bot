require("dotenv").config();
const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
);

const adminIdSet = new Set(
  (process.env.ADMIN_IDS || "")
    .split(",")
    .map((id) => Number(id.trim()))
    .filter(Boolean),
);

function isEnvAdmin(telegramId) {
  return adminIdSet.has(Number(telegramId));
}

async function ensureUser(msgFrom) {
  const telegramId = Number(msgFrom.id);
  const role = isEnvAdmin(telegramId) ? "admin" : "user";

  const { data: existing, error: fetchErr } = await supabase
    .from("bot_users")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;

  if (!existing) {
    const { data, error } = await supabase
      .from("bot_users")
      .insert({
        telegram_id: telegramId,
        username: msgFrom.username || null,
        full_name:
          [msgFrom.first_name, msgFrom.last_name].filter(Boolean).join(" ") ||
          null,
        role,
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  if (role === "admin" && existing.role !== "admin") {
    const { data, error } = await supabase
      .from("bot_users")
      .update({ role: "admin" })
      .eq("telegram_id", telegramId)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  return existing;
}

async function setUserBaseEmail(telegramId, email) {
  const cleanEmail = String(email || "")
    .trim()
    .toLowerCase();
  const { data, error } = await supabase
    .from("bot_users")
    .update({
      base_email: cleanEmail,
      email_set_at: new Date().toISOString(),
    })
    .eq("telegram_id", Number(telegramId))
    .select()
    .single();

  if (error) throw error;
  return data;
}

async function findUserByBaseEmail(email) {
  const cleanEmail = String(email || "")
    .trim()
    .toLowerCase();
  const { data, error } = await supabase
    .from("bot_users")
    .select("*")
    .eq("base_email", cleanEmail)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getUserByTelegramId(targetTelegramId) {
  const { data, error } = await supabase
    .from("bot_users")
    .select("*")
    .eq("telegram_id", Number(targetTelegramId))
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getUsersPaginated(page = 1, pageSize = 5) {
  const safePage = Math.max(1, Number(page) || 1);
  const from = (safePage - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, error, count } = await supabase
    .from("bot_users")
    .select("*", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(from, to);

  if (error) throw error;
  return {
    users: data || [],
    total: count || 0,
    page: safePage,
    totalPages: Math.max(1, Math.ceil((count || 0) / pageSize)),
  };
}

async function getAllActiveUserIds() {
  const { data, error } = await supabase
    .from("bot_users")
    .select("telegram_id")
    .eq("is_blocked", false);

  if (error) throw error;
  return (data || []).map((row) => Number(row.telegram_id)).filter(Boolean);
}

async function createGeneratedEmailRecord(
  baseEmail,
  generatedEmail,
  normalizedEmail,
  assignedTo,
) {
  const { data, error } = await supabase
    .from("generated_emails")
    .insert({
      base_email: baseEmail,
      generated_email: generatedEmail,
      normalized_email: normalizedEmail,
      assigned_to: Number(assignedTo),
      status: "assigned",
    })
    .select()
    .single();

  if (error) throw error;
  return data;
}

async function findEmailByNormalized(normalizedEmail) {
  const { data, error } = await supabase
    .from("generated_emails")
    .select("*")
    .eq("normalized_email", normalizedEmail)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getUserRecentEmails(telegramId, limit = 5) {
  const { data, error } = await supabase
    .from("generated_emails")
    .select("*")
    .eq("assigned_to", Number(telegramId))
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) throw error;
  return data || [];
}

async function getUserRecentOtpLogs(telegramId, limit = 6) {
  const { data, error } = await supabase
    .from("otp_logs")
    .select("*")
    .eq("delivered_to", Number(telegramId))
    .order("received_at", { ascending: false })
    .limit(limit);

  if (error) throw error;
  return data || [];
}

async function getUserCounts(telegramId) {
  const [{ count: mailCount }, { count: otpCount }] = await Promise.all([
    supabase
      .from("generated_emails")
      .select("*", { count: "exact", head: true })
      .eq("assigned_to", Number(telegramId)),
    supabase
      .from("otp_logs")
      .select("*", { count: "exact", head: true })
      .eq("delivered_to", Number(telegramId)),
  ]);

  return {
    mailCount: mailCount || 0,
    otpCount: otpCount || 0,
  };
}

async function getStats() {
  const [
    { count: totalUsers },
    { count: blockedUsers },
    { count: totalEmails },
    { count: totalOtps },
  ] = await Promise.all([
    supabase.from("bot_users").select("*", { count: "exact", head: true }),
    supabase
      .from("bot_users")
      .select("*", { count: "exact", head: true })
      .eq("is_blocked", true),
    supabase
      .from("generated_emails")
      .select("*", { count: "exact", head: true }),
    supabase.from("otp_logs").select("*", { count: "exact", head: true }),
  ]);

  const total = totalUsers || 0;
  const blocked = blockedUsers || 0;

  return {
    totalUsers: total,
    activeUsers: Math.max(0, total - blocked),
    blockedUsers: blocked,
    totalEmails: totalEmails || 0,
    totalOtps: totalOtps || 0,
  };
}

async function setUserRole(targetTelegramId, newRole) {
  const { data, error } = await supabase
    .from("bot_users")
    .update({ role: newRole })
    .eq("telegram_id", Number(targetTelegramId))
    .select()
    .single();

  if (error) throw error;
  return data;
}

async function setUserBlocked(targetTelegramId, blocked) {
  const { data, error } = await supabase
    .from("bot_users")
    .update({ is_blocked: Boolean(blocked) })
    .eq("telegram_id", Number(targetTelegramId))
    .select()
    .single();

  if (error) throw error;
  return data;
}

async function isMessageProcessed(gmailMessageId) {
  const { data, error } = await supabase
    .from("otp_logs")
    .select("id")
    .eq("gmail_message_id", gmailMessageId)
    .maybeSingle();

  if (error) throw error;
  return Boolean(data);
}

async function recordOtpAndUpdateEmail({
  gmailMessageId,
  emailRecord,
  toAddress,
  fromAddress,
  subject,
  otpCode,
  deliveredTo,
}) {
  const nowIso = new Date().toISOString();

  if (emailRecord) {
    await supabase
      .from("generated_emails")
      .update({
        status: "otp_received",
        last_otp: otpCode,
        otp_received_at: nowIso,
      })
      .eq("id", emailRecord.id);
  }

  const { data, error } = await supabase
    .from("otp_logs")
    .insert({
      gmail_message_id: gmailMessageId,
      generated_email_id: emailRecord ? emailRecord.id : null,
      to_address: toAddress,
      from_address: fromAddress,
      subject,
      otp_code: otpCode,
      delivered_to: deliveredTo ? Number(deliveredTo) : null,
      received_at: nowIso,
    })
    .select()
    .single();

  if (error) throw error;
  return data;
}

async function getAdminList() {
  const { data, error } = await supabase
    .from("bot_users")
    .select("telegram_id, username, full_name, role")
    .eq("role", "admin");

  if (error) throw error;
  return data || [];
}

module.exports = {
  supabase,
  ensureUser,
  setUserBaseEmail,
  findUserByBaseEmail,
  getUserByTelegramId,
  getUsersPaginated,
  getAllActiveUserIds,
  createGeneratedEmailRecord,
  findEmailByNormalized,
  getUserRecentEmails,
  getUserRecentOtpLogs,
  getUserCounts,
  getStats,
  setUserRole,
  setUserBlocked,
  isMessageProcessed,
  recordOtpAndUpdateEmail,
  getAdminList,
};
