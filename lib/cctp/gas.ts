/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// Gas budgeted for transactions that can't be estimated ahead, per chain, rounded up from what
// they used onchain. A transfer's can't be estimated before its approval lands, and a remote
// deploy's needs its fee in the wallet first.

import type { Chain, ChainId } from "@/lib/chains";

// A transfer, on its source chain.
export type MeasuredGas = {
  approve: bigint;
  crossChainTransfer: bigint;
};

// Measured in the first testnet runs: Sepolia's crossChainTransfer used 435,370.
const ETHEREUM_SEPOLIA_GAS: MeasuredGas = {
  approve: BigInt(60_000),
  crossChainTransfer: BigInt(440_000),
};

const MEASURED_GAS: Partial<Record<ChainId, MeasuredGas>> = {
  // Arc's crossChainTransfer used 357,983.
  "arc-testnet": {
    approve: BigInt(60_000),
    crossChainTransfer: BigInt(360_000),
  },
  "ethereum-sepolia": ETHEREUM_SEPOLIA_GAS,
  // Base Sepolia's approve used 46,937 and its crossChainTransfer 356,621. Its L1 data fee was
  // under 50,000 wei a transaction, far less than the rounding up.
  "base-sepolia": {
    approve: BigInt(60_000),
    crossChainTransfer: BigInt(360_000),
  },
};

// A chain not measured yet takes Ethereum Sepolia's, the most expensive one measured.
export function measuredGas(chain: Pick<Chain, "id">): MeasuredGas {
  return MEASURED_GAS[chain.id] ?? ETHEREUM_SEPOLIA_GAS;
}

// deployRemoteCrossChainToken on Arc, which sends every remote deploy. Arc Testnet's explorer
// showed 306,204 to 306,228 used on 2026-11-20, a little more for a longer name and symbol.
export const DEPLOY_REMOTE_GAS = BigInt(350_000);
