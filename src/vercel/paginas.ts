// A função da Vercel que serve todas as páginas, do Hub ou de um sistema (variável PAPEL). O mesmo código do servidor local.
// Montada ao carregar: se faltar algo no ambiente, a função não sobe, e o registro diz o nome do que falta.
import type { IncomingMessage, ServerResponse } from "node:http";
import { montarDoAmbiente } from "./ambiente.ts";

const app = montarDoAmbiente((nome) => process.env[nome]);

export default (req: IncomingMessage, res: ServerResponse) => app.atender(req, res);
