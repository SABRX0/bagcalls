// One Kit client for the whole app: the connected wallet pays and signs, devnet RPC sends.
import { createClient } from "@solana/kit";
import { pollingRpc as solanaRpc } from "../../shared/pollingRpc";
import { walletSigner } from "@solana/kit-plugin-wallet";
import { installRpcRetry } from "../../shared/retryFetch";

export const RPC_URL = import.meta.env.VITE_RPC_URL ?? "https://api.devnet.solana.com";
export const CLUSTER = "devnet";
installRpcRetry(RPC_URL);

// version 0: every wallet signs it, and our transactions are small
export const client = createClient()
  .use(walletSigner({ chain: "solana:devnet" }))
  .use(solanaRpc({ rpcUrl: RPC_URL, transactionConfig: { version: 0 } }));

export type AppClient = typeof client;

export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;
export const explorerAddr = (a: string) => `https://explorer.solana.com/address/${a}?cluster=${CLUSTER}`;
