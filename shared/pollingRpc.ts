// A drop in for @solana/kit's solanaRpc plugin that confirms transactions by polling over HTTP
// instead of a websocket. Public devnet often refuses the websocket upgrade, which made every
// send fail even though the transaction landed. Polling rides the same HTTP path as everything
// else, so the 429 retry in retryFetch.ts covers it too.
import { extendClient, type Rpc, type SolanaRpcApi } from "@solana/kit";
import {
  rpcGetMinimumBalance, rpcTransactionPlanner, rpcTransactionPlanSendingExecutor,
  rpcTransactionPlanSigningExecutor, solanaRpc, solanaRpcConnection,
} from "@solana/kit-plugin-rpc";

const RANK = { processed: 0, confirmed: 1, finalized: 2 } as const;
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }, { once: true });
  });

function pollingSubscriptions(rpc: Rpc<SolanaRpcApi>, everyMs: number) {
  return {
    signatureNotifications(signature: string, cfg?: { commitment?: keyof typeof RANK }) {
      const want = RANK[cfg?.commitment ?? "confirmed"];
      return {
        async subscribe({ abortSignal }: { abortSignal: AbortSignal }) {
          return (async function* () {
            while (!abortSignal.aborted) {
              const { context, value } = await rpc.getSignatureStatuses([signature as any]).send({ abortSignal });
              const s = value[0];
              if (s && (s.err || (s.confirmationStatus && RANK[s.confirmationStatus] >= want))) {
                yield { context, value: { err: s.err } };
                return;
              }
              await wait(everyMs, abortSignal);
            }
          })();
        },
      };
    },
    slotNotifications() {
      return {
        async subscribe({ abortSignal }: { abortSignal: AbortSignal }) {
          return (async function* () {
            while (!abortSignal.aborted) {
              const slot = await rpc.getSlot({ commitment: "processed" }).send({ abortSignal });
              yield { slot, parent: slot - 1n, root: slot };
              await wait(everyMs * 2, abortSignal);
            }
          })();
        },
      };
    },
  };
}

// Same signature as solanaRpc, so callers keep their typed client.
export const pollingRpc = ((config: { rpcUrl: string; transactionConfig?: any; pollMs?: number }) => (client: any) => {
  let c: any = solanaRpcConnection({ rpcUrl: config.rpcUrl } as any)(client);
  c = extendClient(c, { rpcSubscriptions: pollingSubscriptions(c.rpc, config.pollMs ?? 1500) });
  c = rpcGetMinimumBalance()(c);
  c = rpcTransactionPlanner(config.transactionConfig)(c);
  c = rpcTransactionPlanSigningExecutor({})(c);
  return rpcTransactionPlanSendingExecutor({})(c);
}) as unknown as typeof solanaRpc;
