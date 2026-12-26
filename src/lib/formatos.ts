// Formatos conferidos em mais de um lugar. Sem nenhum pacote: o vigia agendado (Deno) também carrega este arquivo.

/** Identificador recebido de fora só entra num filtro ou numa função depois de passar aqui. */
export const ehUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Senha já embaralhada em bcrypt. */
export const ehEmbaralhado = (v: unknown): v is string => typeof v === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(v);
