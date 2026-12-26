// O vigia de fora com o pedido e a resposta do Node, a mesma forma da função das páginas.
import type { IncomingMessage, ServerResponse } from "node:http";
import { GET } from "./vigia-de-fora.ts";

export default async (req: IncomingMessage, res: ServerResponse) => {
  if (req.method !== "GET") return void res.writeHead(405).end();
  const r = await GET(new Request("http://interno.invalid/", { headers: { authorization: req.headers.authorization ?? "" } }));
  res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
};
