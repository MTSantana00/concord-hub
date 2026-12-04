import type { ErrorRequestHandler, Express, NextFunction, Request, Response } from "express";

type Handler = ((req: Request, res: Response, next: NextFunction) => unknown) & { __catchesAsync?: true };
interface Layer {
  handle: Handler;
  route?: { stack: Layer[] };
}

/**
 * O Express 4 não pega erro de rota `async`: a promessa rejeitada vira "unhandledRejection" e o Node derruba o processo.
 * Esta função percorre todas as rotas já registradas (inclusive dentro dos Routers) e faz cada promessa rejeitada
 * seguir para o tratador de erros, como um erro comum. Chame depois de registrar as rotas.
 */
export function catchAsyncErrors(app: Express) {
  const root = (app as unknown as { _router?: { stack: Layer[] } })._router;
  walk(root?.stack ?? []);
}

function walk(stack: Layer[]) {
  for (const layer of stack) {
    if (layer.route) walk(layer.route.stack);
    else if (Array.isArray((layer.handle as unknown as { stack?: Layer[] }).stack)) walk((layer.handle as unknown as { stack: Layer[] }).stack);
    else wrap(layer);
  }
}

function wrap(layer: Layer) {
  const fn = layer.handle;
  // 4 argumentos = tratador de erro do Express: fica como está (o Express decide pelo número de argumentos)
  if (typeof fn !== "function" || fn.length === 4 || fn.__catchesAsync) return;
  const safe: Handler = function (this: unknown, req, res, next) {
    const out = fn.call(this, req, res, next);
    if (out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(undefined, next);
    return out;
  };
  safe.__catchesAsync = true;
  layer.handle = safe;
}

/** Último tratador: erros do corpo do pedido mantêm o status (413, 400...); o resto vira 500 com texto genérico e log. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  const status = Number((err as { status?: unknown; statusCode?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    if (res.headersSent) return next(err);
    res.status(status).json({ error: status === 413 ? "O arquivo ou o pedido é grande demais." : "Pedido inválido." });
    return;
  }
  console.error(`Erro em ${req.method} ${req.path}:`, err instanceof Error ? (err.stack ?? err.message) : err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.status(500).json({ error: "Algo deu errado no servidor. Tente de novo." });
};
