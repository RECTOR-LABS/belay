// services/venue/index.ts — mode selection (SPEC-BE §7, §C Plan-2 fan-out):
// consumers never see the mode, only the VenueAdapter interface; the
// `network` field is the ONLY place mode is chosen. mainnet-fork →
// ForkRpcAdapter, otherwise the Phoenix WS/REST mainnet adapter.
import { ForkRpcAdapter, type ForkRpcAdapterOptions } from "./fork-rpc-adapter.ts";
import { PhoenixApiAdapter, type PhoenixApiAdapterOptions } from "./phoenix-api-adapter.ts";
import type { AdapterNetwork, VenueAdapter } from "./types.ts";

export interface VenueAdapterConfig {
  network: AdapterNetwork;
  mainnet?: Omit<PhoenixApiAdapterOptions, "network">;
  fork?: ForkRpcAdapterOptions;
  nowMs?: () => number;
}

export function createVenueAdapter(config: VenueAdapterConfig): VenueAdapter {
  if (config.network === "mainnet-fork") {
    if (!config.fork) {
      throw new TypeError("network mainnet-fork requires fork transport options");
    }
    return new ForkRpcAdapter({ ...config.fork, nowMs: config.nowMs ?? config.fork.nowMs });
  }
  if (!config.mainnet) {
    throw new TypeError("network mainnet requires mainnet transport options");
  }
  return new PhoenixApiAdapter({ ...config.mainnet, network: "mainnet", nowMs: config.nowMs });
}

export { ForkRpcAdapter } from "./fork-rpc-adapter.ts";
export type { ForkRpcAdapterOptions } from "./fork-rpc-adapter.ts";
export { PhoenixApiAdapter } from "./phoenix-api-adapter.ts";
export type { PhoenixApiAdapterOptions } from "./phoenix-api-adapter.ts";
export * from "./types.ts";
