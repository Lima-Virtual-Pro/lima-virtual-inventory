// ============================================================================
// Inventory — Edge Function inventory-api v2 (Lote 2A: tenant por equipe)
// ----------------------------------------------------------------------------
// PARA ENSAIO em projeto de teste, junto com o SQL do Lote 2A. Não publicar
// em produção sem a matriz A/B (duas equipes + conta sem vínculo) aprovada.
//
// Depende do SQL do lote (schema `inventory`):
//   teams (nome/slug/owner_id), team_members (owner/admin/member/viewer,
//   is_active/created_at), team_invites (invited_email, token_hash),
//   team_subscriptions
//   (plan_code/status/quota_bytes/seats/expires_at), team_audit_events e
//   team_id em softwares/software_versions/software_files/history.
// Decisões que o SQL do ensaio precisa sustentar:
//   - team_subscriptions.status aceita 'pending' e quota_bytes aceita 0
//     (equipe criada sem trial configurado nasce 'pending', sem escrita);
//   - team_audit_events.team_id anulável para eventos globais do dono da
//     plataforma (sem equipe); se for NOT NULL, esses registros falham e
//     são apenas logados no servidor, sem derrubar a ação;
//   - colunas atuais presumidas: softwares(name, description, category,
//     platform, tags[], current_version, archived_at, deleted_at,
//     purge_at, created_at, updated_at), software_versions(software_id,
//     version, release_notes, created_at), software_files(software_id,
//     version_id, original_name, object_path, mime_type, size_bytes,
//     checksum_sha256, deleted_at, purge_at, created_at),
//     history(software_id, action, details, created_at). Conferir contra a
//     exportação real antes do ensaio e ajustar nomes divergentes aqui.
//   - bucket privado `software-inventory`; upload só por URL assinada.
//
// Variáveis de ambiente (secrets da função, nunca no código):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (padrão da plataforma),
//   INVENTORY_ALLOWED_ORIGINS (lista por vírgula; padrão abaixo),
//   INVENTORY_OWNER_EMAIL (dono da plataforma),
//   INVENTORY_TRIAL_QUOTA_BYTES + INVENTORY_TRIAL_DAYS (opcionais; sem os
//     dois, equipe nova nasce 'pending'), INVENTORY_TRIAL_SEATS (opcional),
//   app_id legado já existente do Inventory no portal (constante no código,
//     usado só na visão legada somente leitura de admin-licenses).
//
// Regras centrais:
//   - O dono da plataforma NÃO ganha acesso automático ao acervo de equipes
//     alheias: nas ações de equipe ele só age como membro (owner/admin/
//     member/viewer) da própria equipe, via team_members. O poder global
//     dele fica restrito às ações admin-* deste arquivo.
//   - plv_get_app_access NÃO é mais a fonte da licença do Inventory na v2.
//     A licença é da equipe (team_subscriptions). A transição das licenças
//     individuais legadas é decisão do ensaio: o SQL cria a assinatura
//     inicial de cada equipe; esta função não consulta a RPC legada.
//   - Leitura/download de membro valem mesmo com licença vencida. Escrita
//     (criar/editar/versão/upload) exige papel owner/admin/member E licença
//     ativa; destrutivas/archive/unarchive/restore/purge exigem owner/admin
//     E licença ativa (corrige a brecha atual, em que destrutiva não pedia
//     licença). Gestão de membros/convites exige owner/admin (ou owner) e
//     NÃO exige licença ativa, para a equipe conseguir se organizar mesmo
//     vencida — decisão declarada do lote.
//   - Não-membro / cross-tenant: 404 genérico 'não encontrado', sem
//     metadados da equipe alheia.
// ============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = "software-inventory";
const LEGACY_APP_ID = "e9a6c54a-939f-48ca-a4e1-ac2b82f927d2"; // app_id já existente no portal (não é segredo)
const MAX_FILE_BYTES = 262144000; // 250 MB, mesmo teto do front V3.1.1
const DOWNLOAD_TTL_SECONDS = 300;
const TRASH_DAYS = 30;
const INVITE_DAYS = 7;
const MAX_TEAMS_CREATED_PER_USER = 25;
const ADMIN_LIST_MAX = 200;
const USER_SEARCH_MAX_PAGES = 10; // listUsers: até 10 páginas de 1000
const ALLOWED_EXTENSIONS = new Set([
  "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "msi", "exe", "apk",
  "aab", "ipa", "iso", "img", "deb", "rpm", "dmg", "pkg", "bin", "cab",
  "appimage", "snap", "flatpak", "nupkg", "whl", "jar", "war", "ear",
]);
const WRITE_ROLES = ["owner", "admin", "member"];
const DESTRUCTIVE_ROLES = ["owner", "admin"];
const ALL_ROLES = ["owner", "admin", "member", "viewer"];
const INVITABLE_ROLES = ["admin", "member", "viewer"];

type Role = "owner" | "admin" | "member" | "viewer";
type Json = Record<string, unknown>;

interface Membership {
  team_id: string;
  role: Role;
  joined_at: string | null;
  team_name: string | null;
}

interface TeamContext {
  membership: Membership;
  subscription: Json | null;
  licenseActive: boolean;
}

class ApiError extends Error {
  status: number;
  code: string;
  extra: Json;
  constructor(status: number, code: string, message: string, extra: Json = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const env = (name: string): string =>
  String((globalThis as any).Deno?.env?.get(name) ?? "").trim();

const supabase = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  db: { schema: "inventory" },
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------------
// CORS restrito: ecoa só origem permitida; sem Origin (curl/servidor) não
// emite cabeçalho CORS. Origem presente e não permitida = 403.
// ---------------------------------------------------------------------------
function allowedOrigins(): string[] {
  const raw = env("INVENTORY_ALLOWED_ORIGINS") || "https://inventory.limavirtual.com.br";
  return raw.split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin")?.replace(/\/+$/, "") ?? "";
  const headers: Record<string, string> = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && allowedOrigins().includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(req: Request, status: number, payload: Json): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json; charset=utf-8" },
  });
}

// Erro ao cliente: genérico, com código; detalhe interno só no log.
function errorResponse(req: Request, err: unknown): Response {
  if (err instanceof ApiError) {
    return jsonResponse(req, err.status, { error: err.message, code: err.code, ...err.extra });
  }
  console.error("inventory-api erro interno:", err);
  return jsonResponse(req, 500, {
    error: "Erro interno. Tente novamente; se persistir, avise o suporte.",
    code: "internal",
  });
}

const notFound = () => new ApiError(404, "not_found", "não encontrado");

// ---------------------------------------------------------------------------
// Validação de entrada
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function reqUuid(body: Json, field: string): string {
  const v = body[field];
  if (!isUuid(v)) throw new ApiError(400, "invalid_input", `Campo ${field} inválido.`);
  return v;
}

function optUuid(body: Json, field: string): string | null {
  const v = body[field];
  if (v === undefined || v === null || v === "") return null;
  if (!isUuid(v)) throw new ApiError(400, "invalid_input", `Campo ${field} inválido.`);
  return v;
}

function reqText(body: Json, field: string, max: number, min = 1): string {
  const v = typeof body[field] === "string" ? (body[field] as string).trim() : "";
  if (v.length < min || v.length > max) {
    throw new ApiError(400, "invalid_input", `Campo ${field} deve ter entre ${min} e ${max} caracteres.`);
  }
  return v;
}

function optText(body: Json, field: string, max: number): string | null {
  if (body[field] === undefined || body[field] === null) return null;
  if (typeof body[field] !== "string") {
    throw new ApiError(400, "invalid_input", `Campo ${field} inválido.`);
  }
  const v = (body[field] as string).trim();
  if (v.length > max) {
    throw new ApiError(400, "invalid_input", `Campo ${field} excede ${max} caracteres.`);
  }
  return v === "" ? null : v;
}

// tags: array de textos curtos (aceita também texto separado por vírgula).
function parseTags(body: Json): string[] | null {
  if (body.tags === undefined) return null;
  let raw: unknown[] = [];
  if (Array.isArray(body.tags)) raw = body.tags;
  else if (typeof body.tags === "string") raw = body.tags.split(",");
  else throw new ApiError(400, "invalid_input", "Campo tags inválido.");
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new ApiError(400, "invalid_input", "Campo tags inválido.");
    const t = item.trim();
    if (!t) continue;
    if (t.length > 40) throw new ApiError(400, "invalid_input", "Cada tag deve ter até 40 caracteres.");
    if (!tags.includes(t)) tags.push(t);
  }
  if (tags.length > 20) throw new ApiError(400, "invalid_input", "Máximo de 20 tags.");
  return tags;
}

function normalizeEmail(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

function reqEmail(body: Json, field = "email"): string {
  const email = normalizeEmail(body[field]);
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new ApiError(400, "invalid_input", "E-mail inválido.");
  }
  return email;
}

function reqRole(body: Json, allowed: string[]): Role {
  const role = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
  if (!allowed.includes(role)) {
    throw new ApiError(400, "invalid_input", `Papel inválido. Use: ${allowed.join(", ")}.`);
  }
  return role as Role;
}

function pageParams(body: Json, defaultLimit = 100): { limit: number; offset: number } {
  const limitRaw = Number(body.limit ?? defaultLimit);
  const offsetRaw = Number(body.offset ?? 0);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.trunc(limitRaw), 1), ADMIN_LIST_MAX)
    : defaultLimit;
  const offset = Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0;
  return { limit, offset };
}

function fileExtension(name: string): string {
  const lower = name.toLowerCase();
  const parts = lower.split(".");
  return parts.length > 1 ? parts[parts.length - 1] : "";
}

function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "arquivo";
  const cleaned = base.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-")
    .replace(/^[.-]+/, "").slice(0, 120);
  return cleaned || "arquivo";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------------------------------------------------------------------------
// Acesso ao banco: erro de consulta vira 500 genérico (detalhe só no log).
// ---------------------------------------------------------------------------
function check<T>(result: { data: T; error: unknown }, contexto: string): T {
  if (result.error) {
    console.error(`inventory-api falha em ${contexto}:`, result.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente; se persistir, avise o suporte.");
  }
  return result.data;
}

// Histórico do software e auditoria da equipe: falha aqui não derruba a
// ação já concluída, mas fica logada (nunca silenciosa no servidor).
async function logHistory(teamId: string, softwareId: string, action: string, details: Json): Promise<void> {
  const actorId = typeof details.actor_id === "string" ? details.actor_id : null;
  const { error } = await supabase.from("history")
    .insert({ team_id: teamId, software_id: softwareId, actor_id: actorId, action, details });
  if (error) console.error("inventory-api history falhou:", action, error);
}

async function logAudit(teamId: string | null, actorId: string, action: string,
  targetType: string | null, targetId: string | null, details: Json = {}): Promise<void> {
  // Schema executado não tem target_type/target_id: o alvo vai em details.
  const { error } = await supabase.from("team_audit_events").insert({
    team_id: teamId, actor_id: actorId, action,
    details: { ...details, target_type: targetType, target_id: targetId },
  });
  if (error) console.error("inventory-api auditoria falhou:", action, error);
}

// ---------------------------------------------------------------------------
// Autenticação e dono da plataforma
// ---------------------------------------------------------------------------
interface AuthedUser { id: string; email: string; emailConfirmed: boolean }

async function authenticate(req: Request): Promise<AuthedUser> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new ApiError(401, "unauthorized", "Sessão não encontrada. Entre novamente.");
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) {
    throw new ApiError(401, "unauthorized", "Sessão inválida ou expirada. Entre novamente.");
  }
  return {
    id: data.user.id,
    email: normalizeEmail(data.user.email),
    emailConfirmed: Boolean(data.user.email_confirmed_at),
  };
}

// Dono da plataforma: e-mail da variável de ambiente, comparação
// normalizada, exigindo e-mail confirmado. Sem e-mail no código.
function isPlatformOwner(user: AuthedUser): boolean {
  const owner = normalizeEmail(env("INVENTORY_OWNER_EMAIL"));
  return Boolean(owner) && user.emailConfirmed && user.email === owner;
}

function requirePlatformOwner(user: AuthedUser): void {
  if (!isPlatformOwner(user)) {
    throw new ApiError(403, "forbidden", "Ação restrita ao dono da plataforma.");
  }
}

// ---------------------------------------------------------------------------
// Equipes: associações, seleção validada, licença
// ---------------------------------------------------------------------------
async function loadMemberships(userId: string): Promise<Membership[]> {
  const rows = check(await supabase.from("team_members")
    .select("team_id, role, created_at")
    .eq("user_id", userId).eq("is_active", true)
    .order("created_at", { ascending: true }), "team_members do usuário") ?? [];
  if (rows.length === 0) return [];
  const teams = check(await supabase.from("teams")
    .select("id, nome").in("id", rows.map((r: any) => r.team_id)), "teams do usuário") ?? [];
  const names = new Map(teams.map((t: any) => [t.id, t.nome]));
  return rows.map((r: any) => ({
    team_id: r.team_id, role: r.role as Role,
    joined_at: r.created_at ?? null, team_name: names.get(r.team_id) ?? null,
  }));
}

async function loadSubscription(teamId: string): Promise<Json | null> {
  const row = check(await supabase.from("team_subscriptions")
    .select("*").eq("team_id", teamId).maybeSingle(), "team_subscriptions");
  return (row as Json | null) ?? null;
}

function licenseIsActive(sub: Json | null): boolean {
  if (!sub) return false;
  if (!["trialing", "active"].includes(String(sub.status))) return false;
  if (!sub.expires_at) return true;
  return new Date(String(sub.expires_at)).getTime() > Date.now();
}

// Compatibilidade com o front V3.1.1: access {access_level, plan_code,
// expires_at}; status vai como campo extra.
function accessPayload(sub: Json | null): Json {
  return {
    access_level: licenseIsActive(sub) ? "full" : "expired",
    plan_code: sub?.plan_code ?? null,
    expires_at: sub?.expires_at ?? null,
    status: sub?.status ?? "none",
  };
}

function teamsPayload(memberships: Membership[]): Json[] {
  return memberships.map((m) => ({
    id: m.team_id, name: m.team_name, role: m.role, joined_at: m.joined_at,
  }));
}

// body.team_id é só seleção: precisa ser uma associação ativa do usuário.
// Sem team_id: 1 equipe usa ela; várias pede seleção (com a lista das
// equipes dele); nenhuma devolve null se allowNone, senão 403.
function resolveMembership(body: Json, memberships: Membership[], allowNone: boolean): Membership | null {
  const selected = optUuid(body, "team_id");
  if (selected) {
    const found = memberships.find((m) => m.team_id === selected);
    if (!found) throw notFound(); // cross-tenant: sem metadados
    return found;
  }
  if (memberships.length === 1) return memberships[0];
  if (memberships.length > 1) {
    throw new ApiError(409, "team_selection_required",
      "Você participa de mais de uma equipe. Selecione a equipe (team_id).",
      { teams: teamsPayload(memberships) });
  }
  if (allowNone) return null;
  throw new ApiError(403, "no_team",
    "Você ainda não participa de uma equipe. Crie uma equipe ou aceite um convite.");
}

async function teamContext(body: Json, memberships: Membership[]): Promise<TeamContext> {
  const membership = resolveMembership(body, memberships, false) as Membership;
  const subscription = await loadSubscription(membership.team_id);
  return { membership, subscription, licenseActive: licenseIsActive(subscription) };
}

function requireRole(ctx: TeamContext, roles: string[]): void {
  if (!roles.includes(ctx.membership.role)) {
    throw new ApiError(403, "forbidden", "Seu papel nesta equipe não permite esta ação.");
  }
}

function requireWrite(ctx: TeamContext, roles: string[]): void {
  requireRole(ctx, roles);
  if (!ctx.licenseActive) {
    throw new ApiError(403, "license_expired",
      "A licença desta equipe não está ativa. Consulta e downloads continuam; escrita e exclusões estão bloqueadas.");
  }
}

// Soma de bytes dos arquivos registrados (inclui lixeira; purgado já saiu
// da tabela). Paginação para não truncar em equipes grandes.
async function teamUsedBytes(teamId: string): Promise<number> {
  let total = 0;
  const page = 1000;
  for (let from = 0; ; from += page) {
    const rows = check(await supabase.from("software_files")
      .select("size_bytes").eq("team_id", teamId)
      .range(from, from + page - 1), "soma de bytes da equipe") ?? [];
    for (const r of rows) total += Number((r as any).size_bytes) || 0;
    if (rows.length < page) break;
  }
  return total;
}

async function requireQuota(ctx: TeamContext, additionalBytes: number): Promise<void> {
  const quota = Number(ctx.subscription?.quota_bytes);
  if (!ctx.subscription || !Number.isFinite(quota) || quota <= 0) {
    throw new ApiError(409, "quota_not_configured",
      "A quota de armazenamento desta equipe não está configurada. Avise o suporte antes de enviar arquivos.");
  }
  const used = await teamUsedBytes(ctx.membership.team_id);
  if (used + additionalBytes > quota) {
    throw new ApiError(413, "quota_exceeded",
      "Quota de armazenamento da equipe excedida. Exclua permanentemente itens da lixeira ou amplie o plano.");
  }
}

// Software da equipe (qualquer estado) ou 404 genérico.
async function getSoftware(teamId: string, softwareId: string): Promise<any> {
  const row = check(await supabase.from("softwares")
    .select("*").eq("id", softwareId).eq("team_id", teamId).maybeSingle(), "software da equipe");
  if (!row) throw notFound();
  return row;
}

async function getActiveSoftware(teamId: string, softwareId: string): Promise<any> {
  const row = await getSoftware(teamId, softwareId);
  if (row.deleted_at) throw notFound();
  return row;
}

// ---------------------------------------------------------------------------
// Ações do acervo (todas escopadas por team_id)
// ---------------------------------------------------------------------------
async function actionList(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const membership = resolveMembership(body, memberships, true);
  if (!membership) {
    // Estado sem equipe: front mostra criação/convite, sem erro.
    return {
      items: [], role: null, team: null, teams: [], needs_team: true,
      access: { access_level: "expired", plan_code: null, expires_at: null, status: "none" },
    };
  }
  const teamId = membership.team_id;
  const softwares = check(await supabase.from("softwares")
    .select("*").eq("team_id", teamId).is("deleted_at", null)
    .order("name", { ascending: true }), "list softwares") ?? [];
  const versions = check(await supabase.from("software_versions")
    .select("*").eq("team_id", teamId)
    .order("created_at", { ascending: false }), "list versões") ?? [];
  const files = check(await supabase.from("software_files")
    .select("*").eq("team_id", teamId).is("deleted_at", null)
    .order("created_at", { ascending: false }), "list arquivos") ?? [];
  const items = softwares.map((s: any) => ({
    ...s,
    software_versions: versions.filter((v: any) => v.software_id === s.id),
    software_files: files.filter((f: any) => f.software_id === s.id),
  }));
  const subscription = await loadSubscription(teamId);
  return {
    items,
    role: membership.role,
    can_write: WRITE_ROLES.includes(membership.role) && licenseIsActive(subscription),
    team: { id: teamId, name: membership.team_name, role: membership.role },
    teams: teamsPayload(memberships),
    needs_team: false,
    access: accessPayload(subscription),
  };
}

function softwareFields(body: Json, partial: boolean): Json {
  const fields: Json = {};
  if (!partial || body.name !== undefined) fields.name = reqText(body, "name", 160, 2);
  if (!partial || body.description !== undefined) fields.description = optText(body, "description", 2000) ?? "";
  if (!partial || body.category !== undefined) fields.category = optText(body, "category", 80) ?? "Aplicação";
  if (!partial || body.platform !== undefined) fields.platform = optText(body, "platform", 80);
  const tags = parseTags(body);
  if (tags !== null) fields.tags = tags;
  else if (!partial) fields.tags = [];
  return fields;
}

async function actionCreate(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, WRITE_ROLES);
  const teamId = ctx.membership.team_id;
  const version = optText(body, "version", 40) ?? "1.0.0";
  const releaseNotes = optText(body, "release_notes", 2000);
  const software = check(await supabase.from("softwares").insert({
    team_id: teamId, ...softwareFields(body, false),
    current_version: version, archived_at: null, created_by: user.id,
  }).select("*").single(), "create software");
  const versionRow = await supabase.from("software_versions").insert({
    team_id: teamId, software_id: software.id, version,
    release_notes: releaseNotes ?? "", created_by: user.id,
  }).select("*").single();
  if (versionRow.error) {
    // Sem versão inicial o cadastro fica incompleto: desfaz o software.
    await supabase.from("softwares").delete().eq("id", software.id).eq("team_id", teamId);
    console.error("inventory-api create versão inicial falhou:", versionRow.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente; se persistir, avise o suporte.");
  }
  await logHistory(teamId, software.id, "software.created",
    { actor_id: user.id, version });
  return {
    item: {
      ...software, initial_version: versionRow.data,
      software_versions: [versionRow.data], software_files: [],
    },
    team: { id: teamId, name: ctx.membership.team_name, role: ctx.membership.role },
  };
}

async function actionUpdate(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, WRITE_ROLES);
  const teamId = ctx.membership.team_id;
  const id = reqUuid(body, "id");
  await getActiveSoftware(teamId, id);
  const fields = softwareFields(body, true);
  if (Object.keys(fields).length === 0) {
    throw new ApiError(400, "invalid_input", "Nenhum campo para atualizar.");
  }
  const updated = check(await supabase.from("softwares")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", id).eq("team_id", teamId).is("deleted_at", null)
    .select("*").maybeSingle(), "update software");
  if (!updated) throw notFound();
  await logHistory(teamId, id, "software.updated",
    { actor_id: user.id, fields: Object.keys(fields) });
  return { item: updated };
}

async function actionAddVersion(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, WRITE_ROLES);
  const teamId = ctx.membership.team_id;
  const softwareId = reqUuid(body, "software_id");
  await getActiveSoftware(teamId, softwareId);
  const version = reqText(body, "version", 40);
  const releaseNotes = optText(body, "release_notes", 2000);
  const existing = check(await supabase.from("software_versions")
    .select("id").eq("team_id", teamId).eq("software_id", softwareId)
    .eq("version", version).maybeSingle(), "versão duplicada");
  if (existing) {
    throw new ApiError(409, "version_exists", `A versão ${version} já existe neste software.`);
  }
  const row = check(await supabase.from("software_versions").insert({
    team_id: teamId, software_id: softwareId, version,
    release_notes: releaseNotes ?? "", created_by: user.id,
  }).select("*").single(), "add-version");
  check(await supabase.from("softwares")
    .update({ current_version: version, updated_at: new Date().toISOString() })
    .eq("id", softwareId).eq("team_id", teamId), "atualizar versão atual");
  await logHistory(teamId, softwareId, "version.added", { actor_id: user.id, version });
  return { version: row };
}

async function actionArchive(body: Json, user: AuthedUser, memberships: Membership[],
  archive: boolean): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const id = reqUuid(body, "id");
  await getActiveSoftware(teamId, id);
  const patch = archive
    ? { archived_at: new Date().toISOString() }
    : { archived_at: null };
  const updated = check(await supabase.from("softwares")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id).eq("team_id", teamId).is("deleted_at", null)
    .select("*").maybeSingle(), archive ? "archive" : "unarchive");
  if (!updated) throw notFound();
  await logHistory(teamId, id, archive ? "software.archived" : "software.unarchived",
    { actor_id: user.id });
  return { item: updated };
}

async function actionHistory(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  const teamId = ctx.membership.team_id;
  const softwareId = reqUuid(body, "software_id");
  await getSoftware(teamId, softwareId); // confere equipe antes de expor
  const events = check(await supabase.from("history")
    .select("*").eq("team_id", teamId).eq("software_id", softwareId)
    .order("created_at", { ascending: false }).limit(200), "history") ?? [];
  return { events };
}

// ---------------------------------------------------------------------------
// Upload: prepare valida extensão/tamanho/quota e emite URL assinada;
// register confere o objeto real no storage (tamanho real manda).
// ---------------------------------------------------------------------------
async function actionPrepareUpload(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, WRITE_ROLES);
  const teamId = ctx.membership.team_id;
  const softwareId = reqUuid(body, "software_id");
  await getActiveSoftware(teamId, softwareId);
  const versionId = optUuid(body, "version_id");
  if (versionId) {
    const v = check(await supabase.from("software_versions")
      .select("id").eq("id", versionId).eq("team_id", teamId)
      .eq("software_id", softwareId).maybeSingle(), "versão do upload");
    if (!v) throw notFound();
  }
  const fileName = reqText(body, "file_name", 255);
  const ext = fileExtension(fileName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new ApiError(400, "extension_not_allowed",
      `Formato .${ext || "?"} não aceito. Envie o pacote de instalação (zip, msi, exe, apk, iso etc.).`);
  }
  const declared = Number(body.size_bytes);
  if (!Number.isFinite(declared) || declared <= 0 || declared > MAX_FILE_BYTES) {
    throw new ApiError(400, "invalid_input", "Tamanho do arquivo inválido ou acima de 250 MB.");
  }
  await requireQuota(ctx, Math.trunc(declared));
  const path = `teams/${teamId}/software/${softwareId}/versions/${versionId ?? "sem-versao"}/` +
    `${crypto.randomUUID()}-${cleanFileName(fileName)}`;
  const signed = await supabase.storage.from(BUCKET).createSignedUploadUrl(path);
  if (signed.error || !signed.data) {
    console.error("inventory-api createSignedUploadUrl falhou:", signed.error);
    throw new ApiError(500, "internal", "Não foi possível preparar o envio. Tente novamente.");
  }
  return { path, token: signed.data.token, signed_url: signed.data.signedUrl };
}

const OBJECT_PATH_RE =
  /^teams\/([0-9a-f-]{36})\/software\/([0-9a-f-]{36})\/versions\/([0-9a-f-]{36}|sem-versao)\/([0-9a-f-]{36})-(.+)$/i;

async function actionRegisterUpload(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, WRITE_ROLES);
  const teamId = ctx.membership.team_id;
  const path = reqText(body, "path", 600);
  const match = OBJECT_PATH_RE.exec(path);
  if (!match || match[1].toLowerCase() !== teamId.toLowerCase()) throw notFound();
  const softwareId = match[2];
  const pathVersionId = match[3] === "sem-versao" ? null : match[3];
  // Corpo precisa concordar com o caminho (que foi emitido pelo servidor).
  const bodySoftwareId = optUuid(body, "software_id");
  if (bodySoftwareId && bodySoftwareId.toLowerCase() !== softwareId.toLowerCase()) throw notFound();
  const bodyVersionId = optUuid(body, "version_id");
  if ((bodyVersionId ?? null) !== (pathVersionId ?? null) &&
      String(bodyVersionId).toLowerCase() !== String(pathVersionId).toLowerCase()) {
    // Front V3.1.1 prepara sem version_id e registra com a versão atual:
    // nesse caso vale a versão do corpo, conferida abaixo na equipe.
    if (pathVersionId !== null) throw notFound();
  }
  const versionId = pathVersionId ?? bodyVersionId;
  await getActiveSoftware(teamId, softwareId);
  if (versionId) {
    const v = check(await supabase.from("software_versions")
      .select("id").eq("id", versionId).eq("team_id", teamId)
      .eq("software_id", softwareId).maybeSingle(), "versão do registro");
    if (!v) throw notFound();
  }
  const fileName = optText(body, "file_name", 255) ?? match[5];
  if (!ALLOWED_EXTENSIONS.has(fileExtension(fileName)) ||
      !ALLOWED_EXTENSIONS.has(fileExtension(match[5]))) {
    throw new ApiError(400, "extension_not_allowed", "Formato de arquivo não aceito.");
  }
  const duplicate = check(await supabase.from("software_files")
    .select("id").eq("team_id", teamId).eq("object_path", path).maybeSingle(),
    "registro duplicado");
  if (duplicate) {
    throw new ApiError(409, "already_registered", "Este arquivo já foi registrado.");
  }
  // Objeto precisa existir; tamanho real do storage manda (o declarado
  // pelo cliente é ignorado).
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash);
  const base = path.slice(slash + 1);
  const listed = await supabase.storage.from(BUCKET).list(dir, { search: base, limit: 100 });
  if (listed.error) {
    console.error("inventory-api list storage falhou:", listed.error);
    throw new ApiError(500, "internal", "Não foi possível conferir o arquivo enviado.");
  }
  const object = (listed.data ?? []).find((o: any) => o.name === base);
  const realSize = Number(object?.metadata?.size ?? object?.metadata?.contentLength);
  if (!object || !Number.isFinite(realSize) || realSize <= 0) {
    throw new ApiError(400, "object_not_found",
      "O arquivo não foi encontrado no armazenamento. Envie novamente.");
  }
  if (realSize > MAX_FILE_BYTES) {
    throw new ApiError(413, "file_too_large", "Arquivo acima de 250 MB não é aceito.");
  }
  await requireQuota(ctx, realSize);
  // Checksum: só formato sha256 hex válido é aceito; nesta fase ele NÃO é
  // conferido contra o conteúdo do objeto (declaração do lote).
  const checksumRaw = body.checksum_sha256 ?? body.checksum ?? null;
  let checksum: string | null = null;
  if (checksumRaw !== null && checksumRaw !== undefined && checksumRaw !== "") {
    checksum = String(checksumRaw).trim().toLowerCase();
    if (!SHA256_RE.test(checksum)) {
      throw new ApiError(400, "invalid_input", "Checksum inválido (esperado sha256 em hexadecimal).");
    }
  }
  const mime = String(object.metadata?.mimetype ?? optText(body, "mime_type", 160) ??
    "application/octet-stream").slice(0, 160);
  const row = check(await supabase.from("software_files").insert({
    team_id: teamId, software_id: softwareId, version_id: versionId,
    original_name: fileName, object_path: path, mime_type: mime,
    size_bytes: realSize, checksum_sha256: checksum, uploaded_by: user.id,
  }).select("*").single(), "register-upload");
  await logHistory(teamId, softwareId, "file.registered",
    { actor_id: user.id, file_id: row.id, file_name: fileName, size_bytes: realSize });
  return { file: row };
}

async function actionDownload(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  const teamId = ctx.membership.team_id;
  const fileId = reqUuid(body, "file_id");
  const file = check(await supabase.from("software_files")
    .select("*").eq("id", fileId).eq("team_id", teamId)
    .is("deleted_at", null).maybeSingle(), "download arquivo");
  if (!file) throw notFound();
  await getActiveSoftware(teamId, file.software_id);
  const signed = await supabase.storage.from(BUCKET)
    .createSignedUrl(file.object_path, DOWNLOAD_TTL_SECONDS,
      { download: file.original_name ?? true });
  if (signed.error || !signed.data?.signedUrl) {
    console.error("inventory-api createSignedUrl falhou:", signed.error);
    throw new ApiError(500, "internal", "Não foi possível gerar o download. Tente novamente.");
  }
  await logHistory(teamId, file.software_id, "file.downloaded",
    { actor_id: user.id, file_id: file.id });
  return { url: signed.data.signedUrl, expires_in: DOWNLOAD_TTL_SECONDS };
}

// ---------------------------------------------------------------------------
// Lixeira escopada. Ao enviar software à lixeira, software e arquivos ainda
// ativos recebem o MESMO deleted_at; restaurar o software restaura só os
// arquivos com esse carimbo — arquivo que já estava na lixeira por conta
// própria (carimbo anterior) permanece lá. Limitação declarada: a distinção
// depende dessa igualdade de carimbo; registros legados com carimbos
// diferentes não são restaurados junto (comportamento seguro).
// ---------------------------------------------------------------------------
async function actionTrashSoftware(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const id = reqUuid(body, "id");
  await getActiveSoftware(teamId, id);
  const now = new Date();
  const purgeAt = new Date(now.getTime() + TRASH_DAYS * 86400000).toISOString();
  const stamp = now.toISOString();
  check(await supabase.from("software_files")
    .update({ deleted_at: stamp, purge_at: purgeAt })
    .eq("team_id", teamId).eq("software_id", id).is("deleted_at", null),
    "trash arquivos do software");
  check(await supabase.from("softwares")
    .update({ deleted_at: stamp, purge_at: purgeAt, updated_at: stamp })
    .eq("id", id).eq("team_id", teamId).is("deleted_at", null), "trash software");
  await logHistory(teamId, id, "software.trashed", { actor_id: user.id, purge_at: purgeAt });
  return { ok: true, purge_at: purgeAt };
}

async function actionTrashFile(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const fileId = reqUuid(body, "file_id");
  const file = check(await supabase.from("software_files")
    .select("*").eq("id", fileId).eq("team_id", teamId)
    .is("deleted_at", null).maybeSingle(), "trash arquivo");
  if (!file) throw notFound();
  await getActiveSoftware(teamId, file.software_id);
  const now = new Date();
  const purgeAt = new Date(now.getTime() + TRASH_DAYS * 86400000).toISOString();
  check(await supabase.from("software_files")
    .update({ deleted_at: now.toISOString(), purge_at: purgeAt })
    .eq("id", fileId).eq("team_id", teamId).is("deleted_at", null), "trash-file");
  await logHistory(teamId, file.software_id, "file.trashed",
    { actor_id: user.id, file_id: fileId, purge_at: purgeAt });
  return { ok: true, purge_at: purgeAt };
}

async function actionTrashList(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  const teamId = ctx.membership.team_id;
  const softwares = check(await supabase.from("softwares")
    .select("*").eq("team_id", teamId).not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false }), "trash-list softwares") ?? [];
  const files = check(await supabase.from("software_files")
    .select("*").eq("team_id", teamId).not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false }), "trash-list arquivos") ?? [];
  const trashedSoftwareIds = new Set(softwares.map((s: any) => s.id));
  const items = [
    ...softwares.map((s: any) => ({ ...s, kind: "software" })),
    // Arquivo de software que está na lixeira aparece só dentro dele.
    ...files.filter((f: any) => !trashedSoftwareIds.has(f.software_id))
      .map((f: any) => ({ ...f, kind: "file" })),
  ].sort((a: any, b: any) =>
    String(b.deleted_at).localeCompare(String(a.deleted_at)));
  return { items };
}

function trashKind(body: Json): "software" | "file" {
  const kind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "";
  if (kind !== "software" && kind !== "file") {
    throw new ApiError(400, "invalid_input", "Campo kind inválido (software ou file).");
  }
  return kind;
}

async function actionRestoreTrash(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const id = reqUuid(body, "id");
  const kind = trashKind(body);
  if (kind === "software") {
    const software = await getSoftware(teamId, id);
    if (!software.deleted_at) throw notFound();
    // Só os arquivos enviados junto (mesmo carimbo) voltam; ver comentário
    // da seção da lixeira sobre a limitação.
    check(await supabase.from("software_files")
      .update({ deleted_at: null, purge_at: null })
      .eq("team_id", teamId).eq("software_id", id)
      .eq("deleted_at", software.deleted_at), "restore arquivos do software");
    check(await supabase.from("softwares")
      .update({ deleted_at: null, purge_at: null, updated_at: new Date().toISOString() })
      .eq("id", id).eq("team_id", teamId), "restore software");
    await logHistory(teamId, id, "software.restored", { actor_id: user.id });
    return { ok: true };
  }
  const file = check(await supabase.from("software_files")
    .select("*").eq("id", id).eq("team_id", teamId)
    .not("deleted_at", "is", null).maybeSingle(), "restore arquivo");
  if (!file) throw notFound();
  const software = await getSoftware(teamId, file.software_id);
  if (software.deleted_at) {
    throw new ApiError(409, "software_in_trash",
      "Restaure o software primeiro; o arquivo volta junto se foi enviado com ele.");
  }
  check(await supabase.from("software_files")
    .update({ deleted_at: null, purge_at: null })
    .eq("id", id).eq("team_id", teamId), "restore-file");
  await logHistory(teamId, file.software_id, "file.restored",
    { actor_id: user.id, file_id: id });
  return { ok: true };
}

async function removeObjects(paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100).filter(Boolean);
    if (batch.length === 0) continue;
    const { error } = await supabase.storage.from(BUCKET).remove(batch);
    if (error) {
      console.error("inventory-api remove storage falhou:", error);
      throw new ApiError(500, "internal",
        "Não foi possível excluir o arquivo do armazenamento. Nada foi apagado do registro.");
    }
  }
}

async function actionPurgeTrash(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireWrite(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const id = reqUuid(body, "id");
  const kind = trashKind(body);
  const now = Date.now();
  const due = (row: any) => row.purge_at && new Date(row.purge_at).getTime() <= now;
  if (kind === "file") {
    const file = check(await supabase.from("software_files")
      .select("*").eq("id", id).eq("team_id", teamId)
      .not("deleted_at", "is", null).maybeSingle(), "purge arquivo");
    if (!file) throw notFound();
    if (!due(file)) {
      throw new ApiError(409, "purge_not_due",
        "A exclusão permanente só é liberada após o prazo da lixeira.");
    }
    await removeObjects([file.object_path]);
    check(await supabase.from("software_files")
      .delete().eq("id", id).eq("team_id", teamId), "purge-file registro");
    await logHistory(teamId, file.software_id, "file.purged",
      { actor_id: user.id, file_id: id });
    return { ok: true };
  }
  const software = await getSoftware(teamId, id);
  if (!software.deleted_at) throw notFound();
  if (!due(software)) {
    throw new ApiError(409, "purge_not_due",
      "A exclusão permanente só é liberada após o prazo da lixeira.");
  }
  const files = check(await supabase.from("software_files")
    .select("id, object_path").eq("team_id", teamId).eq("software_id", id),
    "purge arquivos do software") ?? [];
  await removeObjects(files.map((f: any) => f.object_path));
  check(await supabase.from("software_files")
    .delete().eq("team_id", teamId).eq("software_id", id), "purge arquivos registro");
  check(await supabase.from("software_versions")
    .delete().eq("team_id", teamId).eq("software_id", id), "purge versões");
  check(await supabase.from("history")
    .delete().eq("team_id", teamId).eq("software_id", id), "purge histórico");
  check(await supabase.from("softwares")
    .delete().eq("id", id).eq("team_id", teamId), "purge software");
  // Histórico do software foi apagado junto; o rastro fica na auditoria.
  await logAudit(teamId, user.id, "software.purged", "software", id,
    { files: files.length });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Equipes: criar, listar, membros, convites, uso
// ---------------------------------------------------------------------------
async function actionTeamsList(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const teams: Json[] = [];
  for (const m of memberships) {
    const sub = await loadSubscription(m.team_id);
    teams.push({
      id: m.team_id, name: m.team_name, role: m.role, joined_at: m.joined_at,
      access: accessPayload(sub),
    });
  }
  return { teams, needs_team: teams.length === 0 };
}

async function actionTeamCreate(body: Json, user: AuthedUser): Promise<Json> {
  const name = reqText(body, "name", 80, 2);
  const countResult = await supabase.from("teams")
    .select("id", { count: "exact", head: true }).eq("owner_id", user.id);
  if (countResult.error) {
    console.error("inventory-api contar equipes falhou:", countResult.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente.");
  }
  if ((countResult.count ?? 0) >= MAX_TEAMS_CREATED_PER_USER) {
    throw new ApiError(409, "team_limit", "Limite de equipes criadas por conta atingido.");
  }
  const team = check(await supabase.from("teams")
    .insert({ nome: name, owner_id: user.id }).select("*").single(), "team-create");
  const rollback = async () => {
    await supabase.from("team_members").delete().eq("team_id", team.id);
    await supabase.from("team_subscriptions").delete().eq("team_id", team.id);
    await supabase.from("teams").delete().eq("id", team.id);
  };
  const member = await supabase.from("team_members").insert({
    team_id: team.id, user_id: user.id, role: "owner", is_active: true,
  });
  if (member.error) {
    console.error("inventory-api team-create membro falhou:", member.error);
    await rollback();
    throw new ApiError(500, "internal", "Não foi possível criar a equipe. Tente novamente.");
  }
  // Assinatura inicial: trial/piloto só se o ambiente definir quota E dias;
  // senão 'pending' (sem escrita) até o dono da plataforma liberar.
  const trialQuota = Number(env("INVENTORY_TRIAL_QUOTA_BYTES"));
  const trialDays = Number(env("INVENTORY_TRIAL_DAYS"));
  const trialSeats = Number(env("INVENTORY_TRIAL_SEATS"));
  const seats = Number.isFinite(trialSeats) && trialSeats > 0 ? Math.trunc(trialSeats) : 5;
  const hasTrial = Number.isFinite(trialQuota) && trialQuota > 0 &&
    Number.isFinite(trialDays) && trialDays > 0;
  const subscription = hasTrial
    ? {
      team_id: team.id, plan_code: "piloto", status: "trialing",
      quota_bytes: Math.trunc(trialQuota), seats,
      expires_at: new Date(Date.now() + trialDays * 86400000).toISOString(),
    }
    : {
      team_id: team.id, plan_code: "piloto", status: "pending",
      quota_bytes: 0, seats, expires_at: null,
    };
  const subResult = await supabase.from("team_subscriptions").insert(subscription);
  if (subResult.error) {
    console.error("inventory-api team-create assinatura falhou:", subResult.error);
    await rollback();
    throw new ApiError(500, "internal",
      "Não foi possível criar a equipe (configuração de licença). Avise o suporte.");
  }
  await logAudit(team.id, user.id, "team.created", "team", team.id,
    { status: subscription.status });
  return {
    team: { id: team.id, name: team.nome, role: "owner" },
    access: accessPayload(subscription as Json),
  };
}

async function memberEmails(userIds: string[]): Promise<Map<string, string | null>> {
  const emails = new Map<string, string | null>();
  for (const id of [...new Set(userIds)].slice(0, ADMIN_LIST_MAX)) {
    const { data, error } = await supabase.auth.admin.getUserById(id);
    emails.set(id, error ? null : normalizeEmail(data?.user?.email) || null);
  }
  return emails;
}

async function actionTeamMembersList(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const rows = check(await supabase.from("team_members")
    .select("*").eq("team_id", teamId)
    .order("created_at", { ascending: true }).limit(ADMIN_LIST_MAX),
    "team-members-list") ?? [];
  const emails = await memberEmails(rows.map((r: any) => r.user_id));
  return {
    team: { id: teamId, name: ctx.membership.team_name, role: ctx.membership.role },
    members: rows.map((r: any) => ({
      user_id: r.user_id, email: emails.get(r.user_id) ?? null,
      role: r.role, status: r.is_active ? "active" : "removed",
      joined_at: r.created_at ?? null, removed_at: null,
    })),
  };
}

async function countActiveMembers(teamId: string): Promise<number> {
  const result = await supabase.from("team_members")
    .select("user_id", { count: "exact", head: true })
    .eq("team_id", teamId).eq("is_active", true);
  if (result.error) {
    console.error("inventory-api contar membros falhou:", result.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente.");
  }
  return result.count ?? 0;
}

async function requireSeatAvailable(teamId: string): Promise<void> {
  const sub = await loadSubscription(teamId);
  const seats = Number(sub?.seats);
  if (!sub || !Number.isFinite(seats) || seats <= 0) return; // sem assentos definidos, não trava
  if (await countActiveMembers(teamId) >= seats) {
    throw new ApiError(409, "seats_full",
      "A equipe atingiu o limite de assentos do plano. Remova um membro ou amplie o plano.");
  }
}

async function actionTeamInviteCreate(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const email = reqEmail(body);
  const role = reqRole(body, INVITABLE_ROLES); // convite nunca é owner
  // Convite pendente anterior para o mesmo e-mail é revogado (um válido por vez).
  check(await supabase.from("team_invites")
    .update({ revoked_at: new Date().toISOString() })
    .eq("team_id", teamId).eq("invited_email", email)
    .is("accepted_at", null).is("revoked_at", null), "revogar convite anterior");
  const token = randomToken();
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400000).toISOString();
  const invite = check(await supabase.from("team_invites").insert({
    team_id: teamId, invited_email: email, role, token_hash: await sha256Hex(token),
    expires_at: expiresAt, created_by: user.id,
  }).select("id, invited_email, role, expires_at, created_at").single(), "team-invite-create");
  await logAudit(teamId, user.id, "member.invited", "invite", invite.id, { role });
  // Token puro só aparece nesta resposta, uma única vez; no banco, só o hash.
  return { invite: { ...invite, email: invite.invited_email }, token };
}

async function actionTeamInviteAccept(body: Json, user: AuthedUser): Promise<Json> {
  const token = reqText(body, "token", 200, 20);
  if (!user.email || !user.emailConfirmed) {
    throw new ApiError(403, "email_not_confirmed",
      "Confirme o e-mail da sua conta antes de aceitar um convite.");
  }
  const invite = check(await supabase.from("team_invites")
    .select("*").eq("token_hash", await sha256Hex(token)).maybeSingle(),
    "team-invite-accept busca");
  const invalid = () => new ApiError(400, "invite_invalid",
    "Convite inválido, expirado ou já utilizado. Peça um novo convite.");
  if (!invite || invite.accepted_at || invite.revoked_at ||
      new Date(invite.expires_at).getTime() <= Date.now()) throw invalid();
  if (normalizeEmail(invite.invited_email) !== user.email) {
    throw new ApiError(403, "invite_email_mismatch",
      "Este convite foi emitido para outro e-mail. Entre com a conta convidada.");
  }
  const existing = check(await supabase.from("team_members")
    .select("*").eq("team_id", invite.team_id).eq("user_id", user.id).maybeSingle(),
    "team-invite-accept membro");
  if (existing?.is_active) {
    throw new ApiError(409, "already_member", "Você já participa desta equipe.");
  }
  await requireSeatAvailable(invite.team_id);
  const memberPayload = {
    team_id: invite.team_id, user_id: user.id, role: invite.role,
    is_active: true,
  };
  const upsert = existing
    ? await supabase.from("team_members").update(memberPayload)
      .eq("team_id", invite.team_id).eq("user_id", user.id)
    : await supabase.from("team_members").insert(memberPayload);
  if (upsert.error) {
    console.error("inventory-api team-invite-accept membro falhou:", upsert.error);
    throw new ApiError(500, "internal", "Não foi possível aceitar o convite. Tente novamente.");
  }
  check(await supabase.from("team_invites")
    .update({ accepted_at: new Date().toISOString(), accepted_by: user.id })
    .eq("id", invite.id).is("accepted_at", null).is("revoked_at", null),
    "team-invite-accept marcar");
  const team = check(await supabase.from("teams")
    .select("id, nome").eq("id", invite.team_id).maybeSingle(), "team-invite-accept equipe");
  await logAudit(invite.team_id, user.id, "member.joined", "invite", invite.id,
    { role: invite.role });
  return { team: { id: invite.team_id, name: team?.nome ?? null, role: invite.role } };
}

async function actionTeamInviteRevoke(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const inviteId = reqUuid(body, "invite_id");
  const updated = check(await supabase.from("team_invites")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", inviteId).eq("team_id", teamId)
    .is("accepted_at", null).is("revoked_at", null)
    .select("id").maybeSingle(), "team-invite-revoke");
  if (!updated) throw notFound();
  await logAudit(teamId, user.id, "member.invite_revoked", "invite", inviteId);
  return { ok: true };
}

async function getMember(teamId: string, userId: string): Promise<any> {
  const row = check(await supabase.from("team_members")
    .select("*").eq("team_id", teamId).eq("user_id", userId).maybeSingle(),
    "membro da equipe");
  if (!row) throw notFound();
  return row;
}

async function countActiveOwners(teamId: string): Promise<number> {
  const result = await supabase.from("team_members")
    .select("user_id", { count: "exact", head: true })
    .eq("team_id", teamId).eq("is_active", true).eq("role", "owner");
  if (result.error) {
    console.error("inventory-api contar owners falhou:", result.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente.");
  }
  return result.count ?? 0;
}

async function actionTeamMemberRole(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, ["owner"]);
  const teamId = ctx.membership.team_id;
  const targetId = reqUuid(body, "user_id");
  const role = reqRole(body, INVITABLE_ROLES);
  const target = await getMember(teamId, targetId);
  if (target.role === "owner") {
    // Não rebaixar o último owner; troca de owner é team-transfer-owner.
    throw new ApiError(409, "owner_protected",
      "O owner da equipe não pode ser rebaixado aqui. Use a transferência de owner.");
  }
  check(await supabase.from("team_members").update({ role })
    .eq("team_id", teamId).eq("user_id", targetId), "team-member-role");
  await logAudit(teamId, user.id, "member.role_changed", "user", targetId,
    { from: target.role, to: role });
  return { ok: true };
}

async function actionTeamMemberRemove(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, DESTRUCTIVE_ROLES);
  const teamId = ctx.membership.team_id;
  const targetId = reqUuid(body, "user_id");
  if (targetId === user.id) {
    throw new ApiError(409, "cannot_remove_self",
      "Você não pode remover a si mesmo por aqui.");
  }
  const target = await getMember(teamId, targetId);
  if (target.role === "owner") {
    throw new ApiError(409, "owner_protected", "O owner da equipe não pode ser removido.");
  }
  // Admin remove member/viewer; remover admin é só do owner (decisão declarada).
  if (ctx.membership.role === "admin" && target.role === "admin") {
    throw new ApiError(403, "forbidden", "Somente o owner pode remover um admin.");
  }
  check(await supabase.from("team_members")
    .update({ is_active: false })
    .eq("team_id", teamId).eq("user_id", targetId), "team-member-remove");
  await logAudit(teamId, user.id, "member.removed", "user", targetId,
    { role: target.role });
  return { ok: true };
}

async function actionTeamTransferOwner(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  requireRole(ctx, ["owner"]);
  const teamId = ctx.membership.team_id;
  const targetId = reqUuid(body, "user_id");
  if (targetId === user.id) {
    throw new ApiError(400, "invalid_input", "Você já é o owner desta equipe.");
  }
  const target = await getMember(teamId, targetId);
  if (!target.is_active) throw notFound();
  // Sem transação via PostgREST: rebaixa o atual antes (índice de owner
  // único) e desfaz se a promoção falhar. Ideal do lote: RPC transacional
  // no SQL; até lá, janela breve sem owner é o limite declarado.
  check(await supabase.from("team_members").update({ role: "admin" })
    .eq("team_id", teamId).eq("user_id", user.id), "transfer rebaixar atual");
  const promote = await supabase.from("team_members").update({ role: "owner" })
    .eq("team_id", teamId).eq("user_id", targetId);
  if (promote.error) {
    console.error("inventory-api transfer promover falhou:", promote.error);
    await supabase.from("team_members").update({ role: "owner" })
      .eq("team_id", teamId).eq("user_id", user.id);
    throw new ApiError(500, "internal", "Não foi possível transferir. Nada foi alterado.");
  }
  const ownerUpdate = await supabase.from("teams")
    .update({ owner_id: targetId }).eq("id", teamId);
  if (ownerUpdate.error) {
    console.error("inventory-api transfer owner_id falhou:", ownerUpdate.error);
    await supabase.from("team_members").update({ role: "admin" })
      .eq("team_id", teamId).eq("user_id", targetId);
    await supabase.from("team_members").update({ role: "owner" })
      .eq("team_id", teamId).eq("user_id", user.id);
    throw new ApiError(500, "internal", "Não foi possível transferir. Nada foi alterado.");
  }
  await logAudit(teamId, user.id, "team.owner_transferred", "user", targetId,
    { from_user_id: user.id });
  return { ok: true };
}

async function actionTeamUsage(body: Json, user: AuthedUser, memberships: Membership[]): Promise<Json> {
  const ctx = await teamContext(body, memberships);
  const teamId = ctx.membership.team_id;
  const count = async (table: string, extra?: (q: any) => any): Promise<number> => {
    let q = supabase.from(table).select("id", { count: "exact", head: true })
      .eq("team_id", teamId);
    if (extra) q = extra(q);
    const result = await q;
    if (result.error) {
      console.error(`inventory-api usage ${table} falhou:`, result.error);
      throw new ApiError(500, "internal", "Erro interno. Tente novamente.");
    }
    return result.count ?? 0;
  };
  const used = await teamUsedBytes(teamId);
  const quota = Number(ctx.subscription?.quota_bytes);
  return {
    team: { id: teamId, name: ctx.membership.team_name, role: ctx.membership.role },
    used_bytes: used,
    quota_bytes: Number.isFinite(quota) && quota > 0 ? quota : null,
    access: accessPayload(ctx.subscription),
    counts: {
      softwares: await count("softwares", (q) => q.is("deleted_at", null)),
      versions: await count("software_versions"),
      files: await count("software_files", (q) => q.is("deleted_at", null)),
      trash_softwares: await count("softwares", (q) => q.not("deleted_at", "is", null)),
      trash_files: await count("software_files", (q) => q.not("deleted_at", "is", null)),
      members: await countActiveMembers(teamId),
      seats: Number(ctx.subscription?.seats) || null,
    },
  };
}

// ---------------------------------------------------------------------------
// Administração do dono da plataforma (admin-*): exige dono verificado no
// servidor via INVENTORY_OWNER_EMAIL. Admin comum de equipe e licença
// vencida não dão acesso a nada aqui. Cada ação é auditada em
// team_audit_events (team_id quando houver; global = null, ver cabeçalho).
// ---------------------------------------------------------------------------
async function countRows(table: string, extra?: (q: any) => any): Promise<number> {
  let q = supabase.from(table).select("*", { count: "exact", head: true });
  if (extra) q = extra(q);
  const result = await q;
  if (result.error) {
    console.error(`inventory-api admin count ${table} falhou:`, result.error);
    throw new ApiError(500, "internal", "Erro interno. Tente novamente.");
  }
  return result.count ?? 0;
}

async function globalUsedBytes(): Promise<number> {
  let total = 0;
  const page = 1000;
  for (let from = 0; ; from += page) {
    const rows = check(await supabase.from("software_files")
      .select("size_bytes").range(from, from + page - 1), "bytes globais") ?? [];
    for (const r of rows) total += Number((r as any).size_bytes) || 0;
    if (rows.length < page) break;
  }
  return total;
}

async function actionAdminOverview(body: Json, user: AuthedUser): Promise<Json> {
  const soon = new Date(Date.now() + 7 * 86400000).toISOString();
  const purgeSoonSoftwares = check(await supabase.from("softwares")
    .select("id, team_id, name, deleted_at, purge_at")
    .not("deleted_at", "is", null).not("purge_at", "is", null)
    .lte("purge_at", soon).order("purge_at", { ascending: true }).limit(20),
    "admin purge próximos softwares") ?? [];
  const purgeSoonFiles = check(await supabase.from("software_files")
    .select("id, team_id, software_id, original_name, deleted_at, purge_at")
    .not("deleted_at", "is", null).not("purge_at", "is", null)
    .lte("purge_at", soon).order("purge_at", { ascending: true }).limit(20),
    "admin purge próximos arquivos") ?? [];
  const subs = check(await supabase.from("team_subscriptions")
    .select("status"), "admin assinaturas por status") ?? [];
  const byStatus: Record<string, number> = {};
  for (const s of subs) byStatus[String((s as any).status)] = (byStatus[String((s as any).status)] ?? 0) + 1;
  const overview = {
    teams: await countRows("teams"),
    members_active: await countRows("team_members", (q) => q.eq("is_active", true)),
    softwares: await countRows("softwares", (q) => q.is("deleted_at", null)),
    versions: await countRows("software_versions"),
    files: await countRows("software_files", (q) => q.is("deleted_at", null)),
    used_bytes: await globalUsedBytes(),
    trash_softwares: await countRows("softwares", (q) => q.not("deleted_at", "is", null)),
    trash_files: await countRows("software_files", (q) => q.not("deleted_at", "is", null)),
    subscriptions_by_status: byStatus,
    purge_due_or_next_7_days: [
      ...purgeSoonSoftwares.map((s: any) => ({ ...s, kind: "software" })),
      ...purgeSoonFiles.map((f: any) => ({ ...f, kind: "file" })),
    ].sort((a: any, b: any) => String(a.purge_at).localeCompare(String(b.purge_at))).slice(0, 20),
  };
  await logAudit(null, user.id, "admin.overview", null, null);
  return { overview };
}

async function actionAdminMembers(body: Json, user: AuthedUser): Promise<Json> {
  const { limit, offset } = pageParams(body);
  // Limite declarado: página de até 200 membros; e-mail via getUserById.
  const rows = check(await supabase.from("team_members")
    .select("*").order("created_at", { ascending: true })
    .range(offset, offset + limit), "admin-members") ?? [];
  const page = rows.slice(0, limit);
  const teamIds = [...new Set(page.map((r: any) => r.team_id))];
  const teams = teamIds.length
    ? check(await supabase.from("teams").select("id, nome").in("id", teamIds),
      "admin-members equipes") ?? []
    : [];
  const names = new Map(teams.map((t: any) => [t.id, t.nome]));
  const emails = await memberEmails(page.map((r: any) => r.user_id));
  await logAudit(null, user.id, "admin.members_listed", null, null, { limit, offset });
  return {
    members: page.map((r: any) => ({
      team_id: r.team_id, team_name: names.get(r.team_id) ?? null,
      user_id: r.user_id, email: emails.get(r.user_id) ?? null,
      role: r.role, status: r.is_active ? "active" : "removed",
      active: Boolean(r.is_active),
      joined_at: r.created_at ?? null, removed_at: null,
    })),
    limit, offset, has_more: rows.length > limit,
  };
}

// Conta existente por e-mail: listUsers paginado até o limite declarado.
async function findUserByEmail(email: string): Promise<any | null> {
  for (let page = 1; page <= USER_SEARCH_MAX_PAGES; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.error("inventory-api listUsers falhou:", error);
      throw new ApiError(500, "internal", "Não foi possível consultar as contas. Tente novamente.");
    }
    const users = data?.users ?? [];
    const found = users.find((u: any) => normalizeEmail(u.email) === email);
    if (found) return found;
    if (users.length < 1000) return null;
  }
  return null;
}

async function getTeamOr404(teamId: string): Promise<any> {
  const team = check(await supabase.from("teams")
    .select("*").eq("id", teamId).maybeSingle(), "equipe alvo admin");
  if (!team) throw notFound();
  return team;
}

// Proteções das ações admin sobre membros: nunca remover/desativar/
// rebaixar o próprio dono da plataforma nem o último owner da equipe.
async function guardAdminMemberTarget(teamId: string, targetId: string,
  target: any, action: string): Promise<void> {
  const emails = await memberEmails([targetId]);
  const ownerEmail = normalizeEmail(env("INVENTORY_OWNER_EMAIL"));
  if (ownerEmail && emails.get(targetId) === ownerEmail) {
    throw new ApiError(409, "owner_protected",
      "O dono da plataforma não pode ser removido, desativado ou rebaixado.");
  }
  if (target?.role === "owner" && target?.is_active &&
      (await countActiveOwners(teamId)) <= 1) {
    throw new ApiError(409, "owner_protected",
      `O último owner da equipe não pode ser alvo de ${action}. Transfira o owner antes.`);
  }
}

async function actionAdminMemberAdd(body: Json, user: AuthedUser): Promise<Json> {
  const teamId = reqUuid(body, "team_id");
  const email = reqEmail(body);
  const role = reqRole(body, ALL_ROLES);
  const team = await getTeamOr404(teamId);
  const account = await findUserByEmail(email);
  if (!account) {
    throw new ApiError(404, "user_not_found",
      "Conta não encontrada. A pessoa precisa entrar uma vez com Google no Inventory antes de ser adicionada.");
  }
  if (role === "owner" && (await countActiveOwners(teamId)) > 0) {
    const current = await getMember(teamId, account.id).catch(() => null);
    if (!current || current.role !== "owner" || !current.is_active) {
      throw new ApiError(409, "owner_exists",
        "A equipe já tem owner. Use a transferência de owner ou escolha outro papel.");
    }
  }
  const existing = check(await supabase.from("team_members")
    .select("*").eq("team_id", teamId).eq("user_id", account.id).maybeSingle(),
    "admin-member-add existente");
  if (!existing || !existing.is_active) await requireSeatAvailable(teamId);
  const payload = {
    team_id: teamId, user_id: account.id, role, is_active: true,
  };
  const result = existing
    ? await supabase.from("team_members").update(payload)
      .eq("team_id", teamId).eq("user_id", account.id)
    : await supabase.from("team_members").insert(payload);
  if (result.error) {
    console.error("inventory-api admin-member-add falhou:", result.error);
    throw new ApiError(500, "internal", "Não foi possível adicionar o membro.");
  }
  if (role === "owner") {
    check(await supabase.from("teams").update({ owner_id: account.id })
      .eq("id", teamId), "admin-member-add owner_id");
  }
  await logAudit(teamId, user.id, "admin.member_added", "user", account.id, { role });
  return {
    member: {
      team_id: teamId, team_name: team.nome, user_id: account.id,
      email, role, status: "active",
    },
  };
}

async function actionAdminMemberRole(body: Json, user: AuthedUser): Promise<Json> {
  const teamId = reqUuid(body, "team_id");
  const targetId = reqUuid(body, "user_id");
  const role = reqRole(body, ALL_ROLES);
  await getTeamOr404(teamId);
  const target = await getMember(teamId, targetId);
  const rank = (r: string) => ALL_ROLES.indexOf(r);
  if (rank(role) > rank(target.role)) {
    // Rebaixamento: protege dono da plataforma e último owner.
    await guardAdminMemberTarget(teamId, targetId, target, "rebaixamento");
  }
  if (role === "owner" && target.role !== "owner" &&
      (await countActiveOwners(teamId)) > 0) {
    throw new ApiError(409, "owner_exists",
      "A equipe já tem owner. Use a transferência de owner.");
  }
  check(await supabase.from("team_members").update({ role })
    .eq("team_id", teamId).eq("user_id", targetId), "admin-member-role");
  await logAudit(teamId, user.id, "admin.member_role_changed", "user", targetId,
    { from: target.role, to: role });
  return { ok: true };
}

async function actionAdminMemberActive(body: Json, user: AuthedUser): Promise<Json> {
  const teamId = reqUuid(body, "team_id");
  const targetId = reqUuid(body, "user_id");
  if (typeof body.active !== "boolean") {
    throw new ApiError(400, "invalid_input", "Campo active (true/false) é obrigatório.");
  }
  await getTeamOr404(teamId);
  const target = await getMember(teamId, targetId);
  if (!body.active) await guardAdminMemberTarget(teamId, targetId, target, "desativação");
  if (body.active && !target.is_active) await requireSeatAvailable(teamId);
  check(await supabase.from("team_members").update({
    is_active: body.active,
  }).eq("team_id", teamId).eq("user_id", targetId), "admin-member-active");
  await logAudit(teamId, user.id,
    body.active ? "admin.member_activated" : "admin.member_deactivated",
    "user", targetId, { role: target.role });
  return { ok: true };
}

async function actionAdminMemberRemove(body: Json, user: AuthedUser): Promise<Json> {
  const teamId = reqUuid(body, "team_id");
  const targetId = reqUuid(body, "user_id");
  await getTeamOr404(teamId);
  const target = await getMember(teamId, targetId);
  await guardAdminMemberTarget(teamId, targetId, target, "remoção");
  check(await supabase.from("team_members").delete()
    .eq("team_id", teamId).eq("user_id", targetId), "admin-member-remove");
  await logAudit(teamId, user.id, "admin.member_removed", "user", targetId,
    { role: target.role });
  return { ok: true };
}

async function actionAdminHistory(body: Json, user: AuthedUser): Promise<Json> {
  const { limit, offset } = pageParams(body);
  const teamId = optUuid(body, "team_id");
  let q = supabase.from("team_audit_events").select("*")
    .order("created_at", { ascending: false }).range(offset, offset + limit);
  if (teamId) q = q.eq("team_id", teamId);
  const rows = check(await q, "admin-history") ?? [];
  const page = rows.slice(0, limit);
  const emails = await memberEmails(
    page.map((r: any) => r.actor_id).filter(Boolean));
  await logAudit(teamId, user.id, "admin.history_listed", null, null, { limit, offset });
  return {
    events: page.map((r: any) => ({
      ...r, actor_email: r.actor_id ? emails.get(r.actor_id) ?? null : null,
    })),
    limit, offset, has_more: rows.length > limit,
  };
}

async function actionAdminLicenses(body: Json, user: AuthedUser): Promise<Json> {
  const subs = check(await supabase.from("team_subscriptions")
    .select("*").order("expires_at", { ascending: true, nullsFirst: false })
    .limit(ADMIN_LIST_MAX), "admin-licenses") ?? [];
  const teamIds = subs.map((s: any) => s.team_id);
  const teams = teamIds.length
    ? check(await supabase.from("teams").select("id, nome").in("id", teamIds),
      "admin-licenses equipes") ?? []
    : [];
  const names = new Map(teams.map((t: any) => [t.id, t.nome]));

  // Visão legada SOMENTE LEITURA das licenças individuais do portal
  // (public.plv_app_licenses, exportada na parte 7), filtrada pelo app_id
  // já existente do Inventory. Fronteira explícita: conceder, renovar ou
  // revogar licença legada continua sendo feito no portal — esta função
  // nunca escreve em plv_* nem chama plv_get_app_access por outro usuário.
  // A licença que vale no Inventory v2 é a da equipe (team_subscriptions);
  // a lista legada é só conferência da transição. order_id_sha256 NUNCA é
  // selecionado nem devolvido.
  const legacyAppId = LEGACY_APP_ID;
  if (!legacyAppId) {
    throw new ApiError(500, "legacy_not_configured",
      "Visão legada indisponível: app_id do Inventory não configurado.");
  }
  const recentCutoff = new Date(Date.now() - 90 * 86400000).toISOString();
  const legacyResult = await supabase.schema("public").from("plv_app_licenses")
    .select("user_id, app_id, status, plan_code, starts_at, expires_at")
    .eq("app_id", legacyAppId)
    .or(`expires_at.is.null,expires_at.gt.${recentCutoff}`)
    .order("expires_at", { ascending: false, nullsFirst: false })
    .limit(ADMIN_LIST_MAX);
  if (legacyResult.error) {
    // Divergência do schema exportado = erro claro, nunca lista vazia muda.
    console.error("inventory-api admin-licenses legado divergiu:", legacyResult.error);
    throw new ApiError(500, "legacy_schema_mismatch",
      "Visão legada indisponível: public.plv_app_licenses divergiu do schema exportado. Confira a tabela no portal.");
  }
  const legacyRows = legacyResult.data ?? [];
  const legacyEmails = await memberEmails(legacyRows.map((r: any) => r.user_id));
  const now = Date.now();
  const legacyState = (r: any): string => {
    if (r.status !== "active") return String(r.status ?? "unknown");
    if (r.starts_at && new Date(r.starts_at).getTime() > now) return "scheduled";
    if (r.expires_at && new Date(r.expires_at).getTime() <= now) return "expired";
    return "active";
  };
  await logAudit(null, user.id, "admin.licenses_listed", null, null,
    { legacy_rows: legacyRows.length });
  return {
    licenses: subs.map((s: any) => ({
      team_id: s.team_id, team_name: names.get(s.team_id) ?? null,
      plan_code: s.plan_code, status: s.status,
      active: licenseIsActive(s as Json),
      starts_at: s.starts_at ?? null, expires_at: s.expires_at ?? null,
      quota_bytes: s.quota_bytes, seats: s.seats,
    })),
    legacy_individual_licenses: {
      read_only: true,
      note: "Somente leitura para conferência da transição. Conceder/revogar licença legada continua no portal; a licença do Inventory v2 é a da equipe.",
      window_days: 90,
      items: legacyRows.map((r: any) => ({
        user_id: r.user_id,
        email: legacyEmails.get(r.user_id) ?? null,
        status: r.status, state: legacyState(r),
        plan_code: r.plan_code ?? null,
        starts_at: r.starts_at ?? null, expires_at: r.expires_at ?? null,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Roteamento
// ---------------------------------------------------------------------------
const TEAM_ACTIONS: Record<string, (body: Json, user: AuthedUser, m: Membership[]) => Promise<Json>> = {
  "list": actionList,
  "create": actionCreate,
  "update": actionUpdate,
  "add-version": actionAddVersion,
  "archive": (b, u, m) => actionArchive(b, u, m, true),
  "unarchive": (b, u, m) => actionArchive(b, u, m, false),
  "prepare-upload": actionPrepareUpload,
  "register-upload": actionRegisterUpload,
  "download": actionDownload,
  "history": actionHistory,
  "trash-software": actionTrashSoftware,
  "trash-file": actionTrashFile,
  "trash-list": actionTrashList,
  "restore-trash": actionRestoreTrash,
  "purge-trash": actionPurgeTrash,
  "teams-list": actionTeamsList,
  "team-members-list": actionTeamMembersList,
  "team-invite-create": actionTeamInviteCreate,
  "team-invite-revoke": actionTeamInviteRevoke,
  "team-member-role": actionTeamMemberRole,
  "team-member-remove": actionTeamMemberRemove,
  "team-transfer-owner": actionTeamTransferOwner,
  "team-usage": actionTeamUsage,
};

const ADMIN_ACTIONS: Record<string, (body: Json, user: AuthedUser) => Promise<Json>> = {
  "admin-overview": actionAdminOverview,
  "admin-members": actionAdminMembers,
  "admin-member-add": actionAdminMemberAdd,
  "admin-member-role": actionAdminMemberRole,
  "admin-member-active": actionAdminMemberActive,
  "admin-member-remove": actionAdminMemberRemove,
  "admin-history": actionAdminHistory,
  "admin-licenses": actionAdminLicenses,
};

async function handle(req: Request): Promise<Response> {
  const origin = req.headers.get("origin")?.replace(/\/+$/, "") ?? "";
  if (origin && !allowedOrigins().includes(origin)) {
    return jsonResponse(req, 403, { error: "Origem não permitida.", code: "cors_forbidden" });
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResponse(req, 405, { error: "Método não permitido.", code: "method_not_allowed" });
  }
  let body: Json;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body");
    body = parsed as Json;
  } catch {
    return jsonResponse(req, 400, { error: "Corpo da requisição inválido.", code: "invalid_input" });
  }
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const user = await authenticate(req);

  if (action in ADMIN_ACTIONS) {
    requirePlatformOwner(user);
    return jsonResponse(req, 200, await ADMIN_ACTIONS[action](body, user));
  }
  if (action === "team-create") {
    return jsonResponse(req, 200, await actionTeamCreate(body, user));
  }
  if (action === "team-invite-accept") {
    return jsonResponse(req, 200, await actionTeamInviteAccept(body, user));
  }
  const handler = TEAM_ACTIONS[action];
  if (!handler) {
    throw new ApiError(400, "unknown_action", "Ação desconhecida.");
  }
  const memberships = await loadMemberships(user.id);
  return jsonResponse(req, 200, await handler(body, user, memberships));
}

(globalThis as any).Deno.serve(async (req: Request) => {
  try {
    return await handle(req);
  } catch (err) {
    return errorResponse(req, err);
  }
});
