// Cliente del proveedor de confirmaciones. Su contrato es fijo; además de lo
// documentado, se tiene en cuenta lo observado en el sandbox:
// - se decide SIEMPRE por el `status` del cuerpo: un 200 puede traer REJECTED y
//   un 409 trae el estado ya registrado;
// - 429, 503, timeouts, errores de conexión y respuestas inesperadas son fallas
//   técnicas: no deciden nada y se reintentan con el mismo claim_ref;
// - un 404 en el GET significa "no hay registro": hay que reenviar el POST.

export type ProviderOutcome =
  | { kind: 'final'; status: 'CONFIRMED' | 'REJECTED'; httpStatus: number }
  | { kind: 'not_found' }
  | { kind: 'technical'; error: string; rateLimited: boolean; retryAfterMs?: number };

export interface ConfirmationRequest {
  claim_ref: string;
  user_id: string;
  promo_id: string;
}

function finalStatus(body: unknown): 'CONFIRMED' | 'REJECTED' | null {
  const status = (body as { status?: unknown } | null)?.status;
  return status === 'CONFIRMED' || status === 'REJECTED' ? status : null;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function technical(err: unknown): ProviderOutcome {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  const error =
    e?.name === 'TimeoutError' || e?.name === 'AbortError'
      ? 'timeout'
      : `network: ${e?.cause?.code ?? e?.message ?? 'unknown'}`;
  return { kind: 'technical', error, rateLimited: false };
}

/** `Retry-After` en segundos o como fecha HTTP. El sandbox no lo envía, pero un proveedor real puede. */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export class ProviderClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async requestConfirmation(req: ConfirmationRequest): Promise<ProviderOutcome> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/confirmations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = await readJson(res);
      const status = finalStatus(body);
      if (status && (res.status === 200 || res.status === 409 || res.status === 422)) {
        return { kind: 'final', status, httpStatus: res.status };
      }
      return {
        kind: 'technical',
        error: `http ${res.status}`,
        rateLimited: res.status === 429,
        retryAfterMs: retryAfterMs(res.headers.get('retry-after')),
      };
    } catch (err) {
      return technical(err);
    }
  }

  async getConfirmation(claimRef: string): Promise<ProviderOutcome> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/confirmations/${encodeURIComponent(claimRef)}`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = await readJson(res);
      if (res.status === 404) return { kind: 'not_found' };
      const status = finalStatus(body);
      if (res.status === 200 && status) return { kind: 'final', status, httpStatus: 200 };
      return { kind: 'technical', error: `http ${res.status} on GET`, rateLimited: res.status === 429 };
    } catch (err) {
      return technical(err);
    }
  }
}
