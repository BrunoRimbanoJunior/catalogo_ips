export async function callAdmin(token, path, { method = "GET", body, signal } = {}) {
  const response = await fetch(`/support-api/admin${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Admin-Token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000),
  });
  const data = await response.json().catch(() => null);
  if (signal?.aborted) throw new DOMException("Sessão encerrada.", "AbortError");
  if (!response.ok) {
    const wait = response.headers.get("Retry-After");
    const message = response.status === 401 ? "Token administrativo inválido ou sessão encerrada. Entre novamente."
      : response.status === 422 ? "Confira os dados informados."
      : typeof data?.detail === "string" ? data.detail
      : "Backend indisponível. Inicie o servidor administrativo local na porta 8000.";
    const error = new Error(message + (wait ? ` Tente em ${wait} segundos.` : ""));
    error.status = response.status;
    throw error;
  }
  if (!data) throw new Error("Resposta inválida do backend administrativo.");
  return data;
}
