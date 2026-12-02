import { useCallback, useEffect, useRef, useState } from "react";
import { callAdmin } from "../lib/adminApi.mjs";
import SupportAuthPanel from "./SupportAuthPanel";
import "./AdminUsersPanel.css";

const STATUS = { approved: "Aprovado", pending: "Pendente", block: "Bloqueado", cancelled: "Cancelado", canceled: "Cancelado" };
const date = (value) => value ? new Date(value).toLocaleString("pt-BR") : "Sem registro";
const statusLabel = (value) => STATUS[value] || "Não informado";

export default function AdminUsersPanel() {
  const [open, setOpen] = useState(false);
  const [tokenDraft, setTokenDraft] = useState("");
  const [authenticated, setAuthenticated] = useState(false);
  const session = useRef(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [tab, setTab] = useState("users");
  const [supportEmail, setSupportEmail] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [filters, setFilters] = useState({ search: "", status: "all", page: 1 });
  const [listing, setListing] = useState({ items: [], total: 0, page_size: 25 });
  const [loadingList, setLoadingList] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const logout = useCallback(() => {
    session.current?.controller.abort();
    session.current = null;
    setAuthenticated(false);
    setTokenDraft("");
    setListing({ items: [], total: 0, page_size: 25 });
    setSelectedId(null);
    setDetail(null);
    setConfirmation(null);
    setSupportEmail("");
    setSearch("");
    setStatus("all");
    setFilters({ search: "", status: "all", page: 1 });
    setTab("users");
    setError("");
    setNotice("");
  }, []);

  useEffect(() => () => session.current?.controller.abort(), []);

  const request = useCallback(async (path, options = {}) => {
    const active = session.current;
    if (!active) throw new Error("Entre no painel administrativo para continuar.");
    const signal = options.signal ? AbortSignal.any([options.signal, active.controller.signal]) : active.controller.signal;
    try {
      return await callAdmin(active.token, path, { ...options, signal });
    } catch (err) {
      if (err.status === 401 && session.current === active) logout();
      throw err;
    }
  }, [logout]);

  async function login(event) {
    event.preventDefault();
    setLoggingIn(true);
    setError("");
    const active = { token: tokenDraft.trim(), controller: new AbortController() };
    session.current = active;
    try {
      await callAdmin(active.token, "/session", { signal: active.controller.signal });
      setAuthenticated(true);
      setTokenDraft("");
    } catch (err) {
      if (session.current === active) {
        session.current = null;
        setError(err.message || "Não foi possível conectar ao backend administrativo.");
      }
    } finally {
      setLoggingIn(false);
    }
  }

  useEffect(() => {
    if (!authenticated || tab !== "users") return;
    const controller = new AbortController();
    setLoadingList(true);
    const query = new URLSearchParams({ ...filters, page_size: "25" });
    request(`/users?${query}`, { signal: controller.signal })
      .then((data) => {
        const lastPage = Math.max(1, Math.ceil(data.total / data.page_size));
        if (filters.page > lastPage) setFilters((value) => ({ ...value, page: lastPage }));
        else setListing(data);
      })
      .catch((err) => { if (err.name !== "AbortError") setError(err.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingList(false); });
    return () => controller.abort();
  }, [authenticated, tab, filters, revision, request]);

  useEffect(() => {
    if (!authenticated || !selectedId || tab !== "users") return;
    const controller = new AbortController();
    setLoadingDetail(true);
    setDetail(null);
    setConfirmation(null);
    request(`/users/${selectedId}`, { signal: controller.signal })
      .then(setDetail)
      .catch((err) => { if (err.name !== "AbortError") setError(err.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingDetail(false); });
    return () => controller.abort();
  }, [authenticated, selectedId, tab, revision, request]);

  async function applyAction() {
    if (!confirmation || !detail) return;
    const action = confirmation;
    const profile = detail.profile;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (action.kind === "status") {
        await request(`/users/${profile.id}/status`, { method: "POST", body: { status: action.status, expected_status: profile.status } });
        setNotice(action.status === "approved" ? "Cadastro aprovado." : "Cadastro bloqueado. A alteração será percebida na próxima verificação de acesso do aplicativo.");
      } else {
        await request(`/users/${profile.id}/devices/remove`, { method: "POST", body: { user_id: profile.user_id || null, fingerprint: action.fingerprint, legacy: action.legacy } });
        setNotice("Dispositivo removido. O usuário pode cadastrar o dispositivo substituto pelo aplicativo.");
      }
    } catch (err) {
      if (err.name !== "AbortError") setError(err.message || "Não foi possível concluir a ação.");
    } finally {
      setSaving(false);
      setConfirmation(null);
      setRevision((value) => value + 1);
    }
  }

  function openSupport(email = "") {
    setConfirmation(null);
    setError("");
    setNotice("");
    setSupportEmail(email);
    setTab("support");
  }

  const profile = detail?.profile;
  const pages = Math.max(1, Math.ceil(listing.total / listing.page_size));

  return (
    <section className="admin-users">
      <div className="admin-users-heading">
        <div><h3>Administração de usuários</h3><p>Cadastros, autenticação e dispositivos em um só lugar.</p></div>
        <button type="button" disabled={loggingIn} onClick={() => {
          if (open) { logout(); setOpen(false); } else setOpen(true);
        }}>{open ? "Fechar administração" : "Abrir administração"}</button>
      </div>
      {open && !authenticated && (
        <form className="admin-login" onSubmit={login}>
          <label>Token administrativo<input type="password" autoComplete="off" required value={tokenDraft} disabled={loggingIn} onChange={(event) => setTokenDraft(event.target.value)} placeholder="ADMIN_TOKEN do backend local" /></label>
          <button type="submit" disabled={loggingIn || !tokenDraft.trim()}>{loggingIn ? "Entrando..." : "Entrar"}</button>
          <p>O token fica somente em memória e é apagado ao sair. Requer o backend local na porta 8000.</p>
        </form>
      )}
      {open && error && <p className="admin-error" role="alert">{error}</p>}
      {open && authenticated && (
        <>
          <nav className="admin-tabs" aria-label="Administração de usuários">
            <button type="button" aria-pressed={tab === "users"} disabled={saving} onClick={() => { setTab("users"); setError(""); setNotice(""); }}>Usuários</button>
            <button type="button" aria-pressed={tab === "support"} disabled={saving} onClick={() => openSupport()}>Autenticação via suporte</button>
            <button type="button" className="admin-signout" onClick={logout}>Sair da administração</button>
          </nav>
          {notice && <p className="admin-notice" role="status">{notice}</p>}
          {tab === "support" ? <SupportAuthPanel key={supportEmail} adminRequest={request} initialEmail={supportEmail} /> : (
            <>
              <form className="admin-filters" onSubmit={(event) => {
                event.preventDefault(); setFilters({ search: search.trim(), status, page: 1 }); setNotice(""); setError("");
              }}>
                <label>Buscar usuário<input type="search" maxLength={254} placeholder="Nome ou e-mail" value={search} disabled={saving} onChange={(event) => setSearch(event.target.value)} /></label>
                <label>Situação<select value={status} disabled={saving} onChange={(event) => setStatus(event.target.value)}>
                  <option value="all">Todas</option><option value="approved">Aprovados</option><option value="pending">Pendentes</option><option value="block">Bloqueados</option>
                </select></label>
                <button type="submit" disabled={saving || loadingList}>Buscar</button>
                <button type="button" disabled={saving || loadingList} onClick={() => { setError(""); setRevision((value) => value + 1); }}>Atualizar</button>
              </form>
              <p className="admin-small">Tentativas de autenticação sem ficha de cadastro podem ser consultadas pelo e-mail na aba de suporte.</p>
              <div className="admin-workspace">
                <div className="admin-user-list" aria-busy={loadingList}>
                  <p role="status">{loadingList ? "Carregando usuários..." : `${listing.total} cadastro(s) encontrado(s)`}</p>
                  <div className="admin-table-scroll">
                    <table><thead><tr><th>Usuário</th><th>Situação</th><th>Ação</th></tr></thead><tbody>
                      {listing.items.map((item) => <tr key={item.id} className={selectedId === item.id ? "selected" : ""}>
                        <td><strong>{item.full_name || "Nome não informado"}</strong><span>{item.email}</span></td>
                        <td><span className={`admin-badge ${item.status === "approved" ? "approved" : item.status === "block" ? "blocked" : "pending"}`}>{statusLabel(item.status)}</span></td>
                        <td><button type="button" disabled={saving} onClick={() => { setSelectedId(item.id); setNotice(""); setError(""); }}>Gerenciar</button></td>
                      </tr>)}
                      {!loadingList && !listing.items.length && <tr><td colSpan={3}>Nenhum cadastro encontrado.</td></tr>}
                    </tbody></table>
                  </div>
                  <div className="admin-pagination">
                    <button type="button" disabled={saving || loadingList || filters.page <= 1} onClick={() => setFilters((value) => ({ ...value, page: value.page - 1 }))}>Anterior</button>
                    <span>Página {filters.page} de {pages}</span>
                    <button type="button" disabled={saving || loadingList || filters.page >= pages} onClick={() => setFilters((value) => ({ ...value, page: value.page + 1 }))}>Próxima</button>
                  </div>
                </div>
                <aside className="admin-user-detail" aria-label="Detalhes do usuário" aria-busy={loadingDetail}>
                  {loadingDetail ? <p>Carregando cadastro...</p> : !profile ? <p>Selecione um usuário para consultar o cadastro e os dispositivos.</p> : (
                    <>
                      <h4>{profile.full_name || "Nome não informado"}</h4><p>{profile.email}</p>
                      <dl>
                        <div><dt>Situação</dt><dd>{statusLabel(profile.status)}</dd></div>
                        <div><dt>Cadastrado em</dt><dd>{date(profile.created_at)}</dd></div>
                        <div><dt>CPF/CNPJ</dt><dd>{profile.cpf_cnpj || "Não informado"}</dd></div>
                        <div><dt>Telefone</dt><dd>{[profile.phone_area, profile.phone_number].filter(Boolean).join(" ") || "Não informado"}</dd></div>
                        <div><dt>Localidade</dt><dd>{[profile.city, profile.state, profile.country].filter(Boolean).join(" / ") || "Não informada"}</dd></div>
                        <div><dt>Autenticação</dt><dd>{detail.auth_error || (!detail.auth?.auth_exists ? "Não iniciada" : detail.auth.email_confirmed ? "E-mail confirmado" : "Aguardando confirmação do e-mail")}</dd></div>
                        <div><dt>Última entrada</dt><dd>{date(detail.auth?.last_sign_in_at)}</dd></div>
                        <div><dt>Último envio registrado</dt><dd>{date(detail.auth?.confirmation_sent_at)}</dd></div>
                      </dl>
                      <div className="admin-detail-actions">
                        <button type="button" disabled={saving || profile.status === "approved"} onClick={() => setConfirmation({ kind: "status", status: "approved" })}>Aprovar cadastro</button>
                        <button type="button" className="admin-danger" disabled={saving || profile.status === "block"} onClick={() => setConfirmation({ kind: "status", status: "block" })}>Bloquear cadastro</button>
                        <button type="button" disabled={saving} onClick={() => openSupport(profile.email)}>Atender autenticação</button>
                      </div>
                      <h4>Dispositivos cadastrados ({detail.devices.length}/2)</h4>
                      {!detail.devices.length && <p className="admin-small">Nenhum dispositivo vinculado à conta autenticada.</p>}
                      <ul className="admin-devices">{detail.devices.map((device) => <li key={device.fingerprint}>
                        <code>{device.fingerprint}</code><span>{date(device.created_at)}</span>
                        <button type="button" className="admin-danger" disabled={saving} onClick={() => setConfirmation({ kind: "device", fingerprint: device.fingerprint, legacy: false })}>Remover dispositivo</button>
                      </li>)}</ul>
                      {profile.device_fingerprint && <div className="admin-legacy">
                        <strong>Dispositivo do cadastro antigo</strong><code>{profile.device_fingerprint}</code>
                        {!profile.user_id ? <button type="button" disabled={saving} onClick={() => setConfirmation({ kind: "device", fingerprint: profile.device_fingerprint, legacy: true })}>Liberar vínculo antigo</button> : <p className="admin-small">Vínculo pendente de migração. Consulte o suporte técnico antes de removê-lo.</p>}
                      </div>}
                      {confirmation && <div className="admin-confirmation" role="group" aria-label="Confirmar alteração">
                        <strong>{confirmation.kind === "status" ? `${confirmation.status === "approved" ? "Aprovar" : "Bloquear"} o cadastro de ${profile.email}?` : `Remover este dispositivo de ${profile.email}?`}</strong>
                        {confirmation.fingerprint && <code>{confirmation.fingerprint}</code>}
                        <p>{confirmation.kind === "device" ? "A remoção libera a vaga. O dispositivo removido perderá o acesso na próxima verificação do aplicativo." : "A confirmação de e-mail e o limite de dispositivos continuam valendo."}</p>
                        <div className="admin-detail-actions"><button type="button" disabled={saving} onClick={applyAction}>{saving ? "Aplicando..." : "Confirmar alteração"}</button><button type="button" disabled={saving} onClick={() => setConfirmation(null)}>Cancelar</button></div>
                      </div>}
                    </>
                  )}
                </aside>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
