import { useState } from "react";
import "./SupportAuthPanel.css";

function formatDate(value) {
  return value ? new Date(value).toLocaleString("pt-BR") : "Sem registro";
}

export default function SupportAuthPanel({ adminRequest, initialEmail = "" }) {
  const [email, setEmail] = useState(initialEmail);
  const [account, setAccount] = useState(null);
  const [issued, setIssued] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copyMessage, setCopyMessage] = useState("");

  function clearResult() {
    setAccount(null);
    setIssued(null);
    setError("");
    setCopyMessage("");
  }

  async function request(action, payload) {
    return adminRequest(`/support/${action}`, { method: "POST", body: payload });
  }

  async function lookup(event) {
    event.preventDefault();
    clearResult();
    setBusy(true);
    try {
      setAccount(await request("lookup", { email: email.trim().toLowerCase() }));
    } catch (err) {
      setError(err.message || "Não foi possível conectar ao backend administrativo.");
    } finally {
      setBusy(false);
    }
  }

  async function generate() {
    setError("");
    setIssued(null);
    setCopyMessage("");
    setBusy(true);
    try {
      setIssued(await request("otp", { email: account.email, user_id: account.user_id }));
    } catch (err) {
      setError(err.message || "Não foi possível gerar o código.");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setEmail("");
    clearResult();
  }

  return (
    <section className="support-auth">
      <div className="support-auth-heading">
        <div>
          <h3>Autenticação via suporte</h3>
          <p>Atenda usuários que não recebem o código por e-mail.</p>
        </div>
        <button type="button" disabled={busy} onClick={close}>
          Limpar atendimento
        </button>
      </div>
          <form onSubmit={lookup} className="support-auth-form">
            <label>
              E-mail do usuário
              <input type="email" autoComplete="off" autoCapitalize="none" required maxLength={254} value={email} disabled={busy} onChange={(event) => { setEmail(event.target.value); clearResult(); }} placeholder="usuario@empresa.com.br" />
            </label>
            <button type="submit" disabled={busy || !email.trim()}>{busy ? "Aguarde..." : "Consultar e-mail"}</button>
          </form>
          <p className="support-auth-help">A consulta não envia e-mail. Um registro de envio não comprova a entrega na caixa postal.</p>
          {error && <p role="alert" className="support-auth-error">{error}</p>}
          {account && (
            <div className="support-auth-account" aria-live="polite">
              <strong>{account.email}</strong>
              <dl>
                <div><dt>Autenticação</dt><dd>{!account.auth_exists ? "Não iniciada" : account.email_confirmed ? "E-mail confirmado" : "Aguardando confirmação"}</dd></div>
                <div><dt>Cadastro</dt><dd>{{ approved: "Aprovado", pending: "Pendente", block: "Bloqueado" }[account.profile_status] || account.profile_status || "Ainda não concluído"}</dd></div>
                <div><dt>Último envio registrado</dt><dd>{formatDate(account.confirmation_sent_at)}</dd></div>
                <div><dt>Última entrada</dt><dd>{formatDate(account.last_sign_in_at)}</dd></div>
              </dl>
              {account.reason && <p className="support-auth-error">{account.reason}</p>}
              {account.can_generate && !issued && (
                <>
                  <p>Peça ao usuário para deixar aberta a tela que solicita o código. Depois, gere e repasse o código somente ao titular.</p>
                  <button type="button" disabled={busy} onClick={generate}>{busy ? "Gerando..." : "Gerar código de acesso"}</button>
                </>
              )}
            </div>
          )}
          {issued && (
            <div className="support-auth-code" aria-live="polite">
              <p>Código para <strong>{issued.email}</strong></p>
              <output aria-label="Código de acesso temporário">{issued.code}</output>
              <button type="button" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(issued.code);
                  setCopyMessage("Código copiado.");
                } catch {
                  setCopyMessage("Selecione o código e copie manualmente.");
                }
              }}>Copiar código</button>
              {copyMessage && <p role="status">{copyMessage}</p>}
              <p>Gerado em {formatDate(issued.generated_at)}. Uso único; validade definida pelo serviço de autenticação.</p>
              <p>O usuário deve digitar este código no aplicativo e confirmar. Não deve solicitar outro envio após a geração. Nenhum e-mail foi enviado por esta ação.</p>
              <p>A aprovação do cadastro e o limite de dois dispositivos continuam valendo.</p>
            </div>
          )}
    </section>
  );
}
